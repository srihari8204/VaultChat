// auth.go ← routes/auth.js — OTP/Google/refresh auth + encrypted-PII onboarding
// (migration 042). Same endpoints, same status codes, same error strings/shapes.
// Token interop: HS256 {sub, email} access JWTs (jwt.js), bcrypt-hashed opaque
// refresh tokens rotated on use — both verify cross-backend. OTP hashes are
// bcrypt(10) like otp.js; MPIN/answers are argon2id via internal/vault.
// Mail = Resend HTTPS API (email.js), SMS = Twilio REST (sms.js) — same env.
package routes

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/httpx"
	"vaultchat/backend-go/internal/redisx"
	"vaultchat/backend-go/internal/vault"
)

func RegisterAuth(mux *http.ServeMux) {
	mux.HandleFunc("POST /auth/send-otp", authSendOtp)
	mux.HandleFunc("POST /auth/verify-otp", authVerifyOtp)
	mux.HandleFunc("POST /auth/google", authGoogle)
	mux.HandleFunc("POST /auth/refresh", authRefresh)
	mux.HandleFunc("POST /auth/logout", authLogout)
	mux.HandleFunc("POST /auth/send-otp-phone", authSendOtpPhone)
	mux.HandleFunc("POST /auth/verify-otp-phone", authVerifyOtpPhone)
	mux.HandleFunc("POST /auth/onboard/send-otp", authOnboardSendOtp)
	mux.HandleFunc("POST /auth/onboard/verify-otp", authOnboardVerifyOtp)
	mux.HandleFunc("POST /auth/lookup", authLookup)
	mux.HandleFunc("POST /auth/profile/init", authProfileInit)
	mux.HandleFunc("POST /auth/security-questions/save", authSecurityQuestionsSave)
	mux.HandleFunc("GET /auth/security-questions/{userId}", authSecurityQuestionsGet)
	mux.HandleFunc("POST /auth/security-questions/verify", authSecurityQuestionsVerify)
	mux.HandleFunc("POST /auth/mpin/set", authMpinSet)
	mux.HandleFunc("POST /auth/mpin/verify", authMpinVerify)
	mux.HandleFunc("POST /auth/mpin/recover", authMpinRecover)
	mux.HandleFunc("POST /auth/profile/photo", httpx.RequireAuth(authProfilePhoto))
	mux.HandleFunc("POST /auth/mfa/configure", httpx.RequireAuth(authMfaConfigure))
	mux.HandleFunc("GET /auth/profile", httpx.RequireAuth(authProfileGet))
}

// ── small helpers (auth-prefixed; package routes is shared) ────────────

const (
	authOtpTTLSec      = 600 // otp.js OTP_TTL_SECONDS
	authOtpMaxAttempts = 5   // otp.js MAX_ATTEMPTS
	authBcryptRounds   = 10  // otp.js BCRYPT_ROUNDS / jwt.js REFRESH_HASH_ROUNDS
	authRefreshBytes   = 48  // jwt.js REFRESH_BYTES
)

var authHTTP = &http.Client{Timeout: 15 * time.Second}

// authStr mirrors Node's (x || empty-string).toString() coercion.
func authStr(v any) string { return fmt.Sprintf("%v", orEmpty(v)) }

// authTruthy mirrors JS truthiness for decoded-JSON values.
func authTruthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case float64:
		return t != 0 && t == t // 0 and NaN are falsy
	default:
		return true
	}
}

// authStrIfTruthy mirrors `x ? x.toString() : null`.
func authStrIfTruthy(v any) *string {
	if !authTruthy(v) {
		return nil
	}
	s := authStr(v)
	return &s
}

// authClientIP — the caller's address, for the per-IP limits and the audit trail.
//
// Production runs behind Cloudflare → nginx on the same host, so the socket
// peer is the proxy for every request. Keyed on that, each "per IP" limit was a
// single bucket shared by all users: ten sign-up codes an hour for everyone, and
// twenty lookups a minute from anywhere stopped sign-in for everybody. So when —
// and only when — the peer is a loopback or private address (our own proxy),
// take the address the proxy reports. A directly reachable server ignores the
// headers: any client could forge them.
func authClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer := net.ParseIP(host)
	if peer == nil || !(peer.IsLoopback() || peer.IsPrivate()) {
		return host
	}
	for _, h := range []string{"CF-Connecting-IP", "X-Real-IP"} {
		if ip := net.ParseIP(strings.TrimSpace(r.Header.Get(h))); ip != nil {
			return ip.String()
		}
	}
	// nginx appends the address it saw, so only the last entry is its own word.
	xff := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	if ip := net.ParseIP(strings.TrimSpace(xff[len(xff)-1])); ip != nil {
		return ip.String()
	}
	return host
}

// authIPArg is ip as a value for an INET column: nil when it is not an address
// (a unix-socket peer, say), which would otherwise fail the whole statement.
func authIPArg(ip string) *string {
	if net.ParseIP(ip) == nil {
		return nil
	}
	return &ip
}

var authUUIDRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// authUserID returns the one canonical spelling of a user id, or "" when v is
// not one. Postgres reads a uuid in many spellings (upper case, braces, no
// hyphens) that all name the same row, so the string as sent must never key a
// lockout counter: every spelling got its own five MPIN guesses.
func authUserID(v any) string {
	s := strings.TrimSpace(authStr(v))
	if !authUUIDRe.MatchString(s) {
		return ""
	}
	return strings.ToLower(s)
}

var authEmailRe = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)

// authNormalizeEmail — auth.js normalizeEmail: strings only, trim+lower, regex.
func authNormalizeEmail(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	trimmed := strings.ToLower(strings.TrimSpace(s))
	if !authEmailRe.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

var authNonDigitRe = regexp.MustCompile(`\D`)

// authNormalizePhone — auth.js local normalizePhone: digits only, 10-digit
// numbers assumed Indian (prepend 91). "" = invalid.
func authNormalizePhone(v any) string {
	if !authTruthy(v) {
		return ""
	}
	d := authNonDigitRe.ReplaceAllString(authStr(v), "")
	if d == "" {
		return ""
	}
	if len(d) == 10 {
		d = "91" + d
	}
	return d
}

// authHashPhone — HMAC(pepper, sha256(digits)), auth.js hashPhone.
func authHashPhone(norm string) (string, error) {
	sum := sha256.Sum256([]byte(norm))
	return vault.DiscoveryHash(hex.EncodeToString(sum[:]))
}

// authDiscoveryPhoneHash — auth.js discoveryPhoneHash (drops '+', 91-prefix).
func authDiscoveryPhoneHash(phone string) (string, error) {
	digits := authNonDigitRe.ReplaceAllString(phone, "")
	if len(digits) == 10 {
		digits = "91" + digits
	}
	sum := sha256.Sum256([]byte(digits))
	return vault.DiscoveryHash(hex.EncodeToString(sum[:]))
}

// authEnvErr writes the onboarding envelope { error: { code, message } }.
func authEnvErr(w http.ResponseWriter, status int, code, message string) {
	httpx.JSON(w, status, map[string]any{"error": map[string]any{"code": code, "message": message}})
}

func authTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := db.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck — no-op after commit
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func authSafeDecrypt(c *string) *string {
	if c == nil || *c == "" {
		return nil
	}
	v, err := vault.Decrypt(*c)
	if err != nil {
		return nil
	}
	return &v
}

// ── OTP (otp.js: bcrypt-hashed 6-digit codes) ──────────────────────────

func authHashOTP(code string) (string, error) {
	h, err := bcrypt.GenerateFromPassword([]byte(code), authBcryptRounds)
	return string(h), err
}

func authVerifyOTP(code, hashed string) bool {
	if code == "" || hashed == "" {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(hashed), []byte(code)) == nil
}

// ── tokens (jwt.js) ────────────────────────────────────────────────────

func authEnvTTL(name string, def int64) int64 {
	if n, ok := httpx.ParseIntPrefix(os.Getenv(name)); ok {
		return n
	}
	return def
}

// authSignAccess mints the same HS256 {sub, email, iat, exp} token jwt.js does.
func authSignAccess(userID string, email *string) (string, error) {
	now := time.Now().Unix()
	claims := jwt.MapClaims{
		"sub":   userID,
		"email": email,
		"iat":   now,
		"exp":   now + authEnvTTL("JWT_ACCESS_TTL", 15*60),
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).
		SignedString([]byte(os.Getenv("JWT_SECRET")))
}

func authGenRefreshToken() (string, error) {
	b := make([]byte, authRefreshBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func authCompareRefresh(token, hash string) bool {
	if token == "" || hash == "" {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(token)) == nil
}

// authIssueTokens mirrors auth.js issueTokens: access JWT + stored refresh row.
func authIssueTokens(ctx context.Context, r *http.Request, userID string, email *string) (string, string, error) {
	access, err := authSignAccess(userID, email)
	if err != nil {
		return "", "", err
	}
	refresh, err := authGenRefreshToken()
	if err != nil {
		return "", "", err
	}
	refreshHash, err := bcrypt.GenerateFromPassword([]byte(refresh), authBcryptRounds)
	if err != nil {
		return "", "", err
	}
	ipPtr := authIPArg(authClientIP(r))
	_, err = db.Pool.Exec(ctx,
		`INSERT INTO refresh_tokens (user_id, token_hash, expires_at, user_agent, ip)
	     VALUES ($1, $2, NOW() + ($3 || ' seconds')::INTERVAL, $4, $5)`,
		userID, string(refreshHash),
		strconv.FormatInt(authEnvTTL("JWT_REFRESH_TTL", 30*24*60*60), 10),
		truncRunes(r.Header.Get("User-Agent"), 500), ipPtr)
	if err != nil {
		return "", "", err
	}
	return access, refresh, nil
}

// ── users row + publicUser (auth.js publicUser / findOrCreateUser) ─────

const authUserCols = `id, email, name, phone, photo_url, dob, status, online, last_seen_at, auth_provider, email_verified_at, created_at, google_sub, mpin_hash, mfa_enabled, onboarding_complete, first_name_cipher, last_name_cipher, email_cipher, phone_cipher, dob_cipher, status_cipher`

type authUserRow struct {
	ID                 string
	Email              *string
	Name               *string
	Phone              *string
	PhotoURL           *string
	DOB                *time.Time
	Status             *string
	Online             bool
	LastSeenAt         *time.Time
	AuthProvider       *string
	EmailVerifiedAt    *time.Time
	CreatedAt          time.Time
	GoogleSub          *string
	MpinHash           *string
	MfaEnabled         bool
	OnboardingComplete bool
	FirstNameCipher    *string
	LastNameCipher     *string
	EmailCipher        *string
	PhoneCipher        *string
	DOBCipher          *string
	StatusCipher       *string
}

func (u *authUserRow) fields() []any {
	return []any{&u.ID, &u.Email, &u.Name, &u.Phone, &u.PhotoURL, &u.DOB, &u.Status,
		&u.Online, &u.LastSeenAt, &u.AuthProvider, &u.EmailVerifiedAt, &u.CreatedAt,
		&u.GoogleSub, &u.MpinHash, &u.MfaEnabled, &u.OnboardingComplete,
		&u.FirstNameCipher, &u.LastNameCipher, &u.EmailCipher, &u.PhoneCipher,
		&u.DOBCipher, &u.StatusCipher}
}

type authPublicUser struct {
	ID              string        `json:"id"`
	Email           *string       `json:"email"`
	Name            *string       `json:"name"`
	Phone           *string       `json:"phone"`
	PhotoURL        *string       `json:"photoURL"`
	DOB             *string       `json:"dob"`
	Status          *string       `json:"status"`
	Online          bool          `json:"online"`
	LastSeen        *httpx.JSTime `json:"lastSeen"`
	AuthProvider    *string       `json:"authProvider"`
	EmailVerifiedAt *httpx.JSTime `json:"emailVerifiedAt"`
	CreatedAt       httpx.JSTime  `json:"createdAt"`
}

func (u *authUserRow) public() authPublicUser {
	// Legacy plaintext dob is a pg DATE; Node's String(row.dob) renders the JS
	// Date toString form (server TZ is UTC). Unreachable for post-042 rows.
	var legacyDOB *string
	if u.DOB != nil {
		s := u.DOB.UTC().Format("Mon Jan 02 2006 15:04:05 GMT+0000 (Coordinated Universal Time)")
		legacyDOB = &s
	}
	ident := vault.IdentityFromRow(u.FirstNameCipher, u.LastNameCipher, u.EmailCipher,
		u.PhoneCipher, u.DOBCipher, u.StatusCipher,
		u.Name, u.Email, u.Phone, legacyDOB, u.Status)
	return authPublicUser{
		ID: u.ID, Email: ident.Email, Name: ident.Name, Phone: ident.Phone,
		PhotoURL: u.PhotoURL, DOB: ident.DOB, Status: ident.Status,
		Online: u.Online, LastSeen: httpx.JST(u.LastSeenAt), AuthProvider: u.AuthProvider,
		EmailVerifiedAt: httpx.JST(u.EmailVerifiedAt), CreatedAt: httpx.JSTime(u.CreatedAt),
	}
}

type authSessionResp struct {
	AccessToken  string         `json:"accessToken"`
	RefreshToken string         `json:"refreshToken"`
	User         authPublicUser `json:"user"`
	IsNewUser    bool           `json:"isNewUser"`
}

type authTokenPair struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
}

func authFindOrCreateUser(ctx context.Context, email string, name, googleSub *string, authProvider string) (*authUserRow, bool, error) {
	u := &authUserRow{}
	err := db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE email = $1 AND is_deleted = FALSE LIMIT 1`,
		email).Scan(u.fields()...)
	if err == nil {
		updates := []string{}
		params := []any{u.ID}
		if googleSub != nil && u.GoogleSub == nil {
			params = append(params, *googleSub)
			updates = append(updates, fmt.Sprintf("google_sub = $%d", len(params)))
		}
		if u.EmailVerifiedAt == nil {
			updates = append(updates, "email_verified_at = NOW()")
		}
		if len(updates) > 0 {
			err = db.Pool.QueryRow(ctx,
				`UPDATE users SET `+strings.Join(updates, ", ")+` WHERE id = $1 RETURNING `+authUserCols,
				params...).Scan(u.fields()...)
			if err != nil {
				return nil, false, err
			}
		}
		return u, false, nil
	}
	if !db.NoRows(err) {
		return nil, false, err
	}
	if authProvider == "" {
		authProvider = "email"
	}
	err = db.Pool.QueryRow(ctx,
		`INSERT INTO users (email, name, google_sub, auth_provider, email_verified_at)
	     VALUES ($1, $2, $3, $4, NOW())
	     RETURNING `+authUserCols,
		email, name, googleSub, authProvider).Scan(u.fields()...)
	if err != nil {
		return nil, false, err
	}
	return u, true, nil
}

// authAudit — auth.js auditAttempt: best-effort, never blocks auth.
func authAudit(ctx context.Context, userID *string, ip, attemptType string, success bool) {
	_, _ = db.Pool.Exec(ctx,
		`INSERT INTO auth_attempts (user_id, ip_address, attempt_type, success) VALUES ($1, $2, $3, $4)`,
		userID, authIPArg(ip), attemptType, success)
}

// ── Lockout that does not depend on Redis ──────────────────────────────
//
// redisx.Consume fails open: with Redis down or unreachable nothing limited
// guesses at a 6-digit MPIN or at the recovery answers. auth_attempts is in the
// database the check itself needs, so the limit is kept there too.

const (
	authGuessLimit     = 5   // wrong MPIN / recovery attempts allowed …
	authGuessWindowSec = 900 // … within this many seconds
)

// authBeginGuess records an attempt of the given kind ("mpin" | "recover" | "pin",
// the last being the signed-in check that opens hidden chats) for
// an existing user as FAILED and returns its row id; authGuessOK flips it once
// the secret has checked out. When the account already has authGuessLimit
// failures inside the window (counted since its last success) nothing is
// recorded and locked is true, with the seconds left to wait.
//
// Count-then-insert runs under a per-account advisory lock, so a burst of
// parallel requests cannot each see "no failures yet".
func authBeginGuess(ctx context.Context, userID, ip, kind string) (id string, locked bool, waitSec int64, err error) {
	clearedBy := "'recover'"
	switch kind {
	case "mpin":
		clearedBy = "'mpin','recover'" // passing recovery lifts an MPIN lockout
	case "pin":
		clearedBy = "'pin','mpin','recover'" // so does signing in with the MPIN
	}
	err = authTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, kind+":"+userID); err != nil {
			return err
		}
		var n int64
		var wait float64
		if err := tx.QueryRow(ctx, fmt.Sprintf(
			`SELECT COUNT(*),
			        COALESCE(EXTRACT(EPOCH FROM MIN(created_at) + INTERVAL '%[1]d seconds' - NOW()), 0)::float8
			   FROM auth_attempts
			  WHERE user_id = $1 AND attempt_type = $2 AND success = FALSE
			    AND created_at > NOW() - INTERVAL '%[1]d seconds'
			    AND created_at > COALESCE((SELECT MAX(created_at) FROM auth_attempts
			                                WHERE user_id = $1 AND success = TRUE
			                                  AND attempt_type IN (%[2]s)), '-infinity')`,
			authGuessWindowSec, clearedBy), userID, kind).Scan(&n, &wait); err != nil {
			return err
		}
		if n >= authGuessLimit {
			locked = true
			waitSec = int64(wait) + 1
			return nil
		}
		return tx.QueryRow(ctx,
			`INSERT INTO auth_attempts (user_id, ip_address, attempt_type, success)
			 VALUES ($1, $2, $3, FALSE) RETURNING id`, userID, authIPArg(ip), kind).Scan(&id)
	})
	return id, locked, waitSec, err
}

func authGuessOK(ctx context.Context, id string) {
	_, _ = db.Pool.Exec(ctx, `UPDATE auth_attempts SET success = TRUE WHERE id = $1`, id)
}

func authLockedErr(w http.ResponseWriter, waitSec int64) {
	authEnvErr(w, http.StatusLocked, "locked", authLockedMsg(waitSec))
}

// authLockedMsg is shown by the app as it is.
func authLockedMsg(waitSec int64) string {
	if waitSec <= 0 {
		waitSec = authGuessWindowSec
	}
	wait := "1 minute"
	if m := (waitSec + 59) / 60; m > 1 {
		wait = fmt.Sprintf("%d minutes", m)
	}
	return "Too many attempts. Try again in " + wait + "."
}

// ── mail (email.js — Resend HTTPS API) + SMS (sms.js — Twilio REST) ────

func authSendOTPEmail(toEmail, code string) error {
	key := os.Getenv("RESEND_API_KEY")
	if key == "" {
		return fmt.Errorf("RESEND_API_KEY not set")
	}
	from := os.Getenv("EMAIL_FROM")
	if from == "" {
		from = "VaultChat <noreply@corefinite.com>"
	}
	payload, err := json.Marshal(map[string]string{
		"from":    from,
		"to":      toEmail,
		"subject": "Your VaultChat sign-in code",
		"text": "Your VaultChat sign-in code is: " + code + "\n\n" +
			"This code expires in 10 minutes.\n\n" +
			"If you didn't request this, you can safely ignore this email.",
		"html": `
      <div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;">
        <h2 style="margin:0 0 16px;">Your VaultChat sign-in code</h2>
        <p style="font-size:14px;color:#555;margin:0 0 24px;">Enter this code in the app to continue.</p>
        <div style="font-size:32px;font-weight:700;letter-spacing:8px;background:#f4f4f4;padding:16px 24px;border-radius:8px;text-align:center;">` + code + `</div>
        <p style="font-size:13px;color:#888;margin:24px 0 0;">This code expires in 10 minutes. If you didn't request this, ignore this email.</p>
      </div>
    `,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, "https://api.resend.com/emails", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := authHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("resend send failed (%d)", resp.StatusCode)
	}
	return nil
}

func authSmsConfigured() bool {
	return os.Getenv("TWILIO_ACCOUNT_SID") != "" && os.Getenv("TWILIO_AUTH_TOKEN") != "" &&
		(os.Getenv("TWILIO_MESSAGING_SERVICE_SID") != "" || os.Getenv("TWILIO_FROM_NUMBER") != "")
}

func authSendOTPSMS(phone, code string) error {
	if !authSmsConfigured() {
		log.Printf("[sms] OTP for %s: %s (Twilio not configured — visible only here)", phone, code)
		return nil
	}
	sid := os.Getenv("TWILIO_ACCOUNT_SID")
	form := url.Values{}
	form.Set("To", phone)
	form.Set("Body", "Your VaultChat code is "+code+". Don't share it. It expires in 10 minutes.")
	if msgSid := os.Getenv("TWILIO_MESSAGING_SERVICE_SID"); msgSid != "" {
		form.Set("MessagingServiceSid", msgSid)
	} else {
		form.Set("From", os.Getenv("TWILIO_FROM_NUMBER"))
	}
	req, err := http.NewRequest(http.MethodPost,
		"https://api.twilio.com/2010-04-01/Accounts/"+sid+"/Messages.json",
		strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.SetBasicAuth(sid, os.Getenv("TWILIO_AUTH_TOKEN"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := authHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("twilio send failed (%d)", resp.StatusCode)
	}
	return nil
}

// ── POST /auth/send-otp ────────────────────────────────────────────────

func authSendOtp(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Email any `json:"email"`
	}
	_ = httpx.Body(r, &b)
	e := authNormalizeEmail(b.Email)
	if e == "" {
		httpx.Err(w, 400, "Invalid email")
		return
	}

	perEmail := redisx.Consume(ctx, "otp:email:"+e, 3, 3600)
	if !perEmail.Allowed {
		httpx.Err(w, 429, "Too many requests. Try again later.",
			map[string]any{"retryAfter": perEmail.ResetInSec})
		return
	}
	perIP := redisx.Consume(ctx, "otp:ip:"+authClientIP(r), 10, 3600)
	if !perIP.Allowed {
		httpx.Err(w, 429, "Too many requests. Try again later.",
			map[string]any{"retryAfter": perIP.ResetInSec})
		return
	}

	code := genSyncCode()
	codeHash, err := authHashOTP(code)
	if err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	err = authTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW()
	         WHERE email = $1 AND consumed_at IS NULL`, e); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO otp_codes (email, code_hash, expires_at)
	         VALUES ($1, $2, NOW() + ($3 || ' seconds')::INTERVAL)`,
			e, codeHash, strconv.Itoa(authOtpTTLSec))
		return err
	})
	if err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	if err := authSendOTPEmail(e, code); err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/verify-otp ──────────────────────────────────────────────

func authVerifyOtp(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Email any `json:"email"`
		Otp   any `json:"otp"`
		Name  any `json:"name"`
	}
	_ = httpx.Body(r, &b)
	e := authNormalizeEmail(b.Email)
	code := strings.TrimSpace(authStr(b.Otp))
	var namePtr *string
	if name := strings.TrimSpace(authStr(b.Name)); name != "" {
		namePtr = &name
	}

	if e == "" {
		httpx.Err(w, 400, "Invalid email")
		return
	}
	if !sixDigitsRe.MatchString(code) {
		httpx.Err(w, 400, "OTP must be 6 digits")
		return
	}

	var otpID int64
	var codeHash string
	var expiresAt time.Time
	var attempts int
	err := db.Pool.QueryRow(ctx,
		`SELECT id, code_hash, expires_at, attempts
	     FROM otp_codes
	     WHERE email = $1 AND consumed_at IS NULL AND expires_at > NOW()
	     ORDER BY id DESC
	     LIMIT 1`, e).Scan(&otpID, &codeHash, &expiresAt, &attempts)
	if err != nil {
		if db.NoRows(err) {
			httpx.Err(w, 400, "OTP expired or not found. Request a new one.")
		} else {
			httpx.Err(w, 500, "Verification failed")
		}
		return
	}

	if attempts >= authOtpMaxAttempts {
		if _, err := db.Pool.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		httpx.Err(w, 429, "Too many attempts. Request a new code.")
		return
	}

	// Dev-only fixed OTP bypass — same warning as Node: NEVER set DEV_OTP in prod.
	match := (os.Getenv("DEV_OTP") != "" && code == os.Getenv("DEV_OTP")) || authVerifyOTP(code, codeHash)
	if !match {
		if _, err := db.Pool.Exec(ctx,
			`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1`, otpID); err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		httpx.Err(w, 400, "Invalid code")
		return
	}

	if _, err := db.Pool.Exec(ctx,
		`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}

	user, isNewUser, err := authFindOrCreateUser(ctx, e, namePtr, nil, "email")
	if err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}
	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}
	httpx.JSON(w, 200, authSessionResp{access, refresh, user.public(), isNewUser})
}

// ── POST /auth/google ──────────────────────────────────────────────────

// Node verifies the ID token locally via google-auth-library (JWKS). Here we
// use Google's tokeninfo endpoint (validates signature + expiry server-side) —
// same accept/reject outcomes, no new dependency.
func authGoogle(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		IDToken any `json:"idToken"`
		Name    any `json:"name"`
	}
	_ = httpx.Body(r, &b)
	idToken := authStr(b.IDToken)
	name := strings.TrimSpace(authStr(b.Name))
	if idToken == "" {
		httpx.Err(w, 400, "idToken required")
		return
	}
	// The audience check is what ties the token to THIS app. Without a configured
	// client id it used to be skipped, which accepted a Google token issued to
	// any other app or site for the same email — so refuse instead.
	aud := os.Getenv("GOOGLE_WEB_CLIENT_ID")
	if aud == "" {
		log.Printf("[auth/google] refused: GOOGLE_WEB_CLIENT_ID is not set")
		httpx.Err(w, 500, "Google sign-in failed")
		return
	}

	resp, err := authHTTP.Get("https://oauth2.googleapis.com/tokeninfo?id_token=" + url.QueryEscape(idToken))
	if err != nil {
		httpx.Err(w, 500, "Google sign-in failed")
		return
	}
	defer resp.Body.Close()
	var payload struct {
		Sub           string `json:"sub"`
		Email         string `json:"email"`
		EmailVerified string `json:"email_verified"`
		Name          string `json:"name"`
		Aud           string `json:"aud"`
	}
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&payload) != nil {
		// invalid/expired token → Node's verifyIdToken throws → catch-all 500
		httpx.Err(w, 500, "Google sign-in failed")
		return
	}
	if payload.Aud != aud {
		httpx.Err(w, 500, "Google sign-in failed") // audience mismatch throws in Node
		return
	}
	if payload.Email == "" || payload.Sub == "" {
		httpx.Err(w, 400, "Invalid Google token")
		return
	}
	if payload.EmailVerified != "true" {
		httpx.Err(w, 400, "Google email not verified")
		return
	}

	e := authNormalizeEmail(payload.Email)
	if e == "" {
		httpx.Err(w, 400, "Invalid email in Google token")
		return
	}

	var displayName *string
	if name != "" {
		displayName = &name
	} else if payload.Name != "" {
		displayName = &payload.Name
	}
	user, isNewUser, err := authFindOrCreateUser(ctx, e, displayName, &payload.Sub, "google")
	if err != nil {
		httpx.Err(w, 500, "Google sign-in failed")
		return
	}
	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		httpx.Err(w, 500, "Google sign-in failed")
		return
	}
	httpx.JSON(w, 200, authSessionResp{access, refresh, user.public(), isNewUser})
}

// ── POST /auth/refresh ─────────────────────────────────────────────────

func authRefresh(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		RefreshToken any `json:"refreshToken"`
	}
	_ = httpx.Body(r, &b)
	presented := authStr(b.RefreshToken)
	if presented == "" {
		httpx.Err(w, 400, "refreshToken required")
		return
	}

	// Same candidate scan + 30s grace window as Node (see auth.js for why).
	const graceSec = 30
	rows, err := db.Pool.Query(ctx,
		`SELECT id, user_id, token_hash, revoked_at FROM refresh_tokens
	     WHERE expires_at > NOW()
	       AND (revoked_at IS NULL OR revoked_at > NOW() - ($1 || ' seconds')::INTERVAL)
	     ORDER BY id DESC
	     LIMIT 500`, strconv.Itoa(graceSec))
	if err != nil {
		httpx.Err(w, 500, "Refresh failed")
		return
	}
	type cand struct {
		id        int64
		userID    string
		tokenHash string
		revokedAt *time.Time
	}
	cands := []cand{}
	for rows.Next() {
		var c cand
		if err := rows.Scan(&c.id, &c.userID, &c.tokenHash, &c.revokedAt); err != nil {
			rows.Close()
			httpx.Err(w, 500, "Refresh failed")
			return
		}
		cands = append(cands, c)
	}
	rows.Close()

	var match *cand
	for i := range cands {
		if authCompareRefresh(presented, cands[i].tokenHash) {
			match = &cands[i]
			break
		}
	}
	if match == nil {
		httpx.Err(w, 401, "Invalid refresh token")
		return
	}

	user := &authUserRow{}
	err = db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE id = $1 AND is_deleted = FALSE LIMIT 1`,
		match.userID).Scan(user.fields()...)
	if err != nil {
		if db.NoRows(err) {
			if _, err := db.Pool.Exec(ctx,
				`UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, match.id); err != nil {
				httpx.Err(w, 500, "Refresh failed")
				return
			}
			httpx.Err(w, 401, "User no longer exists")
		} else {
			httpx.Err(w, 500, "Refresh failed")
		}
		return
	}

	if match.revokedAt == nil {
		_, err = db.Pool.Exec(ctx,
			`UPDATE refresh_tokens SET revoked_at = NOW(), last_used_at = NOW() WHERE id = $1`, match.id)
	} else {
		_, err = db.Pool.Exec(ctx,
			`UPDATE refresh_tokens SET last_used_at = NOW() WHERE id = $1`, match.id)
	}
	if err != nil {
		httpx.Err(w, 500, "Refresh failed")
		return
	}

	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		httpx.Err(w, 500, "Refresh failed")
		return
	}
	httpx.JSON(w, 200, authTokenPair{access, refresh})
}

// ── POST /auth/logout ──────────────────────────────────────────────────

func authLogout(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		RefreshToken any `json:"refreshToken"`
	}
	_ = httpx.Body(r, &b)
	presented := authStr(b.RefreshToken)
	if presented != "" {
		rows, err := db.Pool.Query(ctx,
			`SELECT id, token_hash FROM refresh_tokens WHERE revoked_at IS NULL AND expires_at > NOW() LIMIT 500`)
		if err != nil {
			httpx.Err(w, 500, "Logout failed")
			return
		}
		type cand struct {
			id        int64
			tokenHash string
		}
		cands := []cand{}
		for rows.Next() {
			var c cand
			if err := rows.Scan(&c.id, &c.tokenHash); err != nil {
				rows.Close()
				httpx.Err(w, 500, "Logout failed")
				return
			}
			cands = append(cands, c)
		}
		rows.Close()
		for _, c := range cands {
			if authCompareRefresh(presented, c.tokenHash) {
				if _, err := db.Pool.Exec(ctx,
					`UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1`, c.id); err != nil {
					httpx.Err(w, 500, "Logout failed")
					return
				}
				break
			}
		}
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/send-otp-phone ──────────────────────────────────────────

func authSendOtpPhone(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Phone any `json:"phone"`
	}
	_ = httpx.Body(r, &b)
	norm := authNormalizePhone(b.Phone)
	if norm == "" || len(norm) < 8 {
		httpx.Err(w, 400, "Invalid phone")
		return
	}
	ph, err := authHashPhone(norm)
	if err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}

	perPhone := redisx.Consume(ctx, "otp:phone:"+ph, 3, 3600)
	if !perPhone.Allowed {
		httpx.Err(w, 429, "Too many requests. Try again later.",
			map[string]any{"retryAfter": perPhone.ResetInSec})
		return
	}
	perIP := redisx.Consume(ctx, "otp:phone-ip:"+authClientIP(r), 10, 3600)
	if !perIP.Allowed {
		httpx.Err(w, 429, "Too many requests. Try again later.",
			map[string]any{"retryAfter": perIP.ResetInSec})
		return
	}

	code := genSyncCode()
	codeHash, err := authHashOTP(code)
	if err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	err = authTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW()
	         WHERE phone_hash = $1 AND consumed_at IS NULL`, ph); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO otp_codes (phone_hash, code_hash, expires_at)
	         VALUES ($1, $2, NOW() + ($3 || ' seconds')::INTERVAL)`,
			ph, codeHash, strconv.Itoa(authOtpTTLSec))
		return err
	})
	if err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	if err := authSendOTPSMS("+"+norm, code); err != nil {
		httpx.Err(w, 500, "Failed to send code")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true, "dev": !authSmsConfigured()})
}

// ── POST /auth/verify-otp-phone ────────────────────────────────────────

func authVerifyOtpPhone(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Phone any `json:"phone"`
		Otp   any `json:"otp"`
		Name  any `json:"name"`
	}
	_ = httpx.Body(r, &b)
	norm := authNormalizePhone(b.Phone)
	code := strings.TrimSpace(authStr(b.Otp))
	var namePtr *string
	if name := strings.TrimSpace(authStr(b.Name)); name != "" {
		namePtr = &name
	}
	if norm == "" {
		httpx.Err(w, 400, "Invalid phone")
		return
	}
	if !sixDigitsRe.MatchString(code) {
		httpx.Err(w, 400, "OTP must be 6 digits")
		return
	}

	ph, err := authHashPhone(norm)
	if err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}

	var otpID int64
	var codeHash string
	var expiresAt time.Time
	var attempts int
	err = db.Pool.QueryRow(ctx,
		`SELECT id, code_hash, expires_at, attempts
	       FROM otp_codes
	       WHERE phone_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
	       ORDER BY id DESC
	       LIMIT 1`, ph).Scan(&otpID, &codeHash, &expiresAt, &attempts)
	if err != nil {
		if db.NoRows(err) {
			httpx.Err(w, 400, "OTP expired or not found. Request a new one.")
		} else {
			httpx.Err(w, 500, "Verification failed")
		}
		return
	}

	if attempts >= authOtpMaxAttempts {
		if _, err := db.Pool.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		httpx.Err(w, 429, "Too many attempts. Request a new code.")
		return
	}

	match := (os.Getenv("DEV_OTP") != "" && code == os.Getenv("DEV_OTP")) || authVerifyOTP(code, codeHash)
	if !match {
		if _, err := db.Pool.Exec(ctx,
			`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1`, otpID); err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		httpx.Err(w, 400, "Invalid code")
		return
	}

	if _, err := db.Pool.Exec(ctx,
		`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}

	// Two modes: linking (caller authenticated) vs signup (no auth header).
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	actingUserID := ""
	if strings.HasPrefix(authHeader, "Bearer ") {
		if sub, _, err := httpx.VerifyAccess(authHeader[7:]); err == nil {
			actingUserID = sub // bad token → fall through to signup mode
		}
	}

	if actingUserID != "" {
		var conflictID string
		err := db.Pool.QueryRow(ctx,
			`SELECT id FROM users WHERE phone_hash = $1 AND id <> $2 AND is_deleted = FALSE LIMIT 1`,
			ph, actingUserID).Scan(&conflictID)
		if err == nil {
			httpx.Err(w, http.StatusConflict, "Phone already linked to another account")
			return
		}
		if !db.NoRows(err) {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		if _, err := db.Pool.Exec(ctx,
			`UPDATE users SET phone = $1, phone_hash = $2 WHERE id = $3`,
			"+"+norm, ph, actingUserID); err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		httpx.JSON(w, 200, map[string]any{"ok": true, "linked": true})
		return
	}

	// Signup-by-phone.
	user := &authUserRow{}
	isNewUser := false
	err = db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE phone_hash = $1 AND is_deleted = FALSE LIMIT 1`,
		ph).Scan(user.fields()...)
	if err != nil {
		if !db.NoRows(err) {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		// email column is UNIQUE; deterministic-but-opaque placeholder local-part.
		placeholderEmail := "phone+" + ph[:12] + "@vaultchat.local"
		err = db.Pool.QueryRow(ctx,
			`INSERT INTO users (email, phone, phone_hash, auth_provider)
	         VALUES ($1, $2, $3, 'phone') RETURNING `+authUserCols,
			placeholderEmail, "+"+norm, ph).Scan(user.fields()...)
		if err != nil {
			httpx.Err(w, 500, "Verification failed")
			return
		}
		isNewUser = true
		if namePtr != nil {
			if _, err := db.Pool.Exec(ctx,
				`UPDATE users SET name = $1 WHERE id = $2`, *namePtr, user.ID); err != nil {
				httpx.Err(w, 500, "Verification failed")
				return
			}
			user.Name = namePtr
		}
	}
	// An account from the email + MPIN sign-up also carries a phone_hash, so this
	// route found it and issued a session on a text message alone — no MPIN, no
	// recovery answers. Those accounts sign in with their MPIN.
	if user.EmailCipher != nil || (user.MpinHash != nil && *user.MpinHash != "") {
		httpx.Err(w, http.StatusForbidden, "This account signs in with its email and MPIN.")
		return
	}

	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		httpx.Err(w, 500, "Verification failed")
		return
	}
	httpx.JSON(w, 200, authSessionResp{access, refresh, user.public(), isNewUser})
}

// ════════════════════════════════════════════════════════════════════════
// Onboarding re-architecture (encrypted PII, migration 042).
// Error envelope: { error: { code, message } }.
// ════════════════════════════════════════════════════════════════════════

var authSecurityQuestionCodes = map[string]bool{
	"first_pet": true, "mother_maiden": true, "birth_city": true, "primary_school": true,
	"childhood_friend": true, "first_car": true, "favourite_teacher": true,
	"street_grew_up": true, "first_job_city": true, "favourite_book": true,
	"oldest_cousin": true, "maternal_grandfather": true,
}

var authWeakMpins = map[string]bool{
	"123456": true, "654321": true, "000000": true, "111111": true, "222222": true,
	"333333": true, "444444": true, "555555": true, "666666": true, "777777": true,
	"888888": true, "999999": true, "123123": true, "121212": true, "112233": true,
	"098765": true, "012345": true,
}

func authIsWeakMpin(m string) bool {
	if !sixDigitsRe.MatchString(m) {
		return true // exactly 6 digits
	}
	if strings.Count(m, m[:1]) == 6 {
		return true // all same
	}
	if strings.Contains("0123456789", m) || strings.Contains("9876543210", m) {
		return true // sequential
	}
	return authWeakMpins[m]
}

func authAgeFromDob(iso string) (int, bool) {
	var d time.Time
	var err error
	for _, layout := range []string{"2006-01-02", time.RFC3339Nano, time.RFC3339} {
		if d, err = time.Parse(layout, iso); err == nil {
			break
		}
	}
	if err != nil {
		return 0, false
	}
	now := time.Now().UTC()
	a := now.Year() - d.Year()
	mo := int(now.Month()) - int(d.Month())
	if mo < 0 || (mo == 0 && now.Day() < d.Day()) {
		a--
	}
	return a, true
}

// ── POST /auth/onboard/send-otp ────────────────────────────────────────

func authOnboardSendOtp(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Email any `json:"email"`
	}
	_ = httpx.Body(r, &b)
	e := vault.NormalizeEmail(authStr(b.Email))
	if e == "" {
		authEnvErr(w, 400, "bad_request", "Invalid email")
		return
	}
	perEmail := redisx.Consume(ctx, "otp:email:"+e, 3, 3600)
	if !perEmail.Allowed {
		authEnvErr(w, 429, "rate_limited", "Too many requests. Try again later.")
		return
	}
	perIP := redisx.Consume(ctx, "otp:ip:"+authClientIP(r), 10, 3600)
	if !perIP.Allowed {
		authEnvErr(w, 429, "rate_limited", "Too many requests. Try again later.")
		return
	}

	code := genSyncCode()
	codeHash, err := authHashOTP(code)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Failed to send code")
		return
	}
	err = authTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW() WHERE email = $1 AND consumed_at IS NULL`, e); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO otp_codes (email, code_hash, expires_at) VALUES ($1, $2, NOW() + ($3 || ' seconds')::INTERVAL)`,
			e, codeHash, strconv.Itoa(authOtpTTLSec))
		return err
	})
	if err != nil {
		authEnvErr(w, 500, "server_error", "Failed to send code")
		return
	}
	if err := authSendOTPEmail(e, code); err != nil {
		authEnvErr(w, 500, "server_error", "Failed to send code")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/onboard/verify-otp ──────────────────────────────────────

func authOnboardVerifyOtp(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Email any `json:"email"`
		Code  any `json:"code"`
	}
	_ = httpx.Body(r, &b)
	e := vault.NormalizeEmail(authStr(b.Email))
	code := strings.TrimSpace(authStr(b.Code))
	if e == "" || code == "" {
		authEnvErr(w, 400, "bad_request", "email and code required")
		return
	}
	var otpID int64
	var codeHash string
	err := db.Pool.QueryRow(ctx,
		`SELECT id, code_hash FROM otp_codes
	     WHERE email = $1 AND consumed_at IS NULL AND expires_at > NOW()
	     ORDER BY expires_at DESC LIMIT 1`, e).Scan(&otpID, &codeHash)
	if err != nil && !db.NoRows(err) {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	if err != nil {
		authEnvErr(w, 401, "invalid_code", "Incorrect or expired code")
		return
	}
	// A code gets authOtpMaxAttempts tries, like /auth/verify-otp. This route had
	// no limit at all: all 1,000,000 codes could be tried inside the ten minutes
	// one stays valid, and a hit is a ticket to create an account for that email.
	// The try is counted BEFORE it is checked, in one statement on the row, so
	// the limit needs no Redis and parallel guesses cannot all read "none yet".
	tag, err := db.Pool.Exec(ctx,
		`UPDATE otp_codes SET attempts = attempts + 1
		  WHERE id = $1 AND attempts < $2 AND consumed_at IS NULL`, otpID, authOtpMaxAttempts)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	if tag.RowsAffected() == 0 {
		if _, err := db.Pool.Exec(ctx,
			`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
			authEnvErr(w, 500, "server_error", "Verification failed")
			return
		}
		authEnvErr(w, 429, "too_many_attempts", "Too many wrong codes. Request a new one.")
		return
	}
	if !authVerifyOTP(code, codeHash) {
		authEnvErr(w, 401, "invalid_code", "Incorrect or expired code")
		return
	}
	if _, err := db.Pool.Exec(ctx,
		`UPDATE otp_codes SET consumed_at = NOW() WHERE id = $1`, otpID); err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	// Ticket binds to the email lookup hash; profile/init requires it.
	el, err := vault.EmailLookup(e)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	ticket, err := vault.SignTicket(el, 900)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true, "emailTicket": ticket})
}

// ── POST /auth/lookup ──────────────────────────────────────────────────

func authLookup(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ipLimit := redisx.Consume(ctx, "auth-ip:"+authClientIP(r), 20, 60)
	if !ipLimit.Allowed {
		authEnvErr(w, 429, "rate_limited", "Too many requests")
		return
	}
	var b struct {
		Email any `json:"email"`
		Phone any `json:"phone"`
	}
	_ = httpx.Body(r, &b)
	email := vault.NormalizeEmail(authStr(b.Email))
	phone := vault.NormalizePhone(authStr(b.Phone))
	if email == "" || phone == "" {
		authEnvErr(w, 400, "bad_request", "email and phone are required")
		return
	}

	el, err := vault.EmailLookup(email)
	if err != nil {
		log.Printf("[auth/lookup] %v", err) // e.g. VAULTCHAT_LOOKUP_PEPPER not set
		authEnvErr(w, 500, "server_error", "Lookup failed")
		return
	}
	pl, err := vault.PhoneLookup(phone)
	if err != nil {
		log.Printf("[auth/lookup] %v", err)
		authEnvErr(w, 500, "server_error", "Lookup failed")
		return
	}
	rows, err := db.Pool.Query(ctx,
		`SELECT id, email_lookup, phone_lookup, onboarding_complete FROM users
	     WHERE (email_lookup = $1 OR phone_lookup = $2) AND is_deleted = FALSE LIMIT 2`,
		el, pl)
	if err != nil {
		log.Printf("[auth/lookup] %v", err) // e.g. column email_lookup does not exist → run migrations
		authEnvErr(w, 500, "server_error", "Lookup failed")
		return
	}
	type hit struct {
		id   string
		el   *string
		pl   *string
		done bool
	}
	hits := []hit{}
	for rows.Next() {
		var h hit
		if err := rows.Scan(&h.id, &h.el, &h.pl, &h.done); err != nil {
			rows.Close()
			authEnvErr(w, 500, "server_error", "Lookup failed")
			return
		}
		hits = append(hits, h)
	}
	rows.Close()

	ip := authClientIP(r)
	for _, h := range hits {
		if h.el != nil && *h.el == el && h.pl != nil && *h.pl == pl {
			authAudit(ctx, &h.id, ip, "lookup", true)
			// onboardingComplete=false: the account row exists but sign-up was
			// never finished (no MPIN). The app sends that person back through
			// sign-up, which /auth/profile/init resumes, instead of to an MPIN
			// prompt nobody can answer.
			if !h.done {
				// No userId for an unfinished account. Nothing needs it (there is
				// no MPIN to verify), and it was the one thing a stranger who knew
				// the email and mobile lacked to finish that sign-up themselves
				// through the ticketless path in authOnboardGate. App builds that
				// predate onboardingComplete treat "exists without a userId" as a
				// new sign-up, which is where they should go.
				httpx.JSON(w, 200, map[string]any{"exists": true, "onboardingComplete": false})
				return
			}
			httpx.JSON(w, 200, map[string]any{"exists": true, "userId": h.id, "onboardingComplete": true})
			return
		}
	}
	phoneTaken, emailTaken := false, false
	for _, h := range hits {
		if h.pl != nil && *h.pl == pl {
			phoneTaken = true
		}
		if h.el != nil && *h.el == el {
			emailTaken = true
		}
	}
	authAudit(ctx, nil, ip, "lookup", false)
	if phoneTaken {
		httpx.JSON(w, 200, map[string]any{"exists": false, "conflict": "phone"})
		return
	}
	if emailTaken {
		httpx.JSON(w, 200, map[string]any{"exists": false, "conflict": "email"})
		return
	}
	httpx.JSON(w, 200, map[string]any{"exists": false})
}

// ── POST /auth/profile/init ────────────────────────────────────────────

func authProfileInit(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		Email         any `json:"email"`
		Phone         any `json:"phone"`
		FirstName     any `json:"firstName"`
		LastName      any `json:"lastName"`
		Dob           any `json:"dob"`
		Status        any `json:"status"`
		ProfilePicUrl any `json:"profilePicUrl"`
		EmailTicket   any `json:"emailTicket"`
	}
	_ = httpx.Body(r, &b)
	email := vault.NormalizeEmail(authStr(b.Email))
	phone := vault.NormalizePhone(authStr(b.Phone))
	firstName := strings.TrimSpace(authStr(b.FirstName))
	lastName := strings.TrimSpace(authStr(b.LastName))
	dob := strings.TrimSpace(authStr(b.Dob))
	status := authStr(b.Status)
	profilePicUrl := authStrIfTruthy(b.ProfilePicUrl)

	if email == "" || phone == "" || firstName == "" || dob == "" {
		authEnvErr(w, 400, "bad_request", "email, phone, firstName and dob are required")
		return
	}
	age, ok := authAgeFromDob(dob)
	if !ok || age < 13 {
		authEnvErr(w, 400, "min_age", "You must be at least 13")
		return
	}
	if len([]rune(status)) > 139 {
		authEnvErr(w, 400, "status_too_long", "Status max 139 characters")
		return
	}

	el, err := vault.EmailLookup(email)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	pl, err := vault.PhoneLookup(phone)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}

	// Email ownership: valid ticket from /auth/onboard/verify-otp for THIS email.
	if !vault.VerifyTicket(authStr(b.EmailTicket), el) {
		authEnvErr(w, 401, "email_unverified", "Verify your email with the code first")
		return
	}

	// An account that already holds this email or mobile blocks a new one —
	// except the caller's OWN unfinished sign-up (same email AND mobile, no MPIN
	// yet). They have just re-proved the email, so carry on with that row; it
	// used to answer "already exists" for ever and strand them.
	resumeID := ""
	{
		rows, qerr := db.Pool.Query(ctx,
			`SELECT id, email_lookup, phone_lookup, onboarding_complete FROM users
		     WHERE (email_lookup = $1 OR phone_lookup = $2) AND is_deleted = FALSE LIMIT 2`,
			el, pl)
		if qerr != nil {
			authEnvErr(w, 500, "server_error", "Could not create profile")
			return
		}
		n := 0
		for rows.Next() {
			var id string
			var rel, rpl *string
			var done bool
			if err := rows.Scan(&id, &rel, &rpl, &done); err != nil {
				rows.Close()
				authEnvErr(w, 500, "server_error", "Could not create profile")
				return
			}
			n++
			if !done && rel != nil && *rel == el && rpl != nil && *rpl == pl {
				resumeID = id
			}
		}
		rows.Close()
		if n > 1 {
			resumeID = ""
		}
		if n > 0 && resumeID == "" {
			authEnvErr(w, http.StatusConflict, "already_exists", "An account already exists for this email or mobile")
			return
		}
	}

	emailC, err := vault.Encrypt(email)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	phoneC, err := vault.Encrypt(phone)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	firstC, err := vault.Encrypt(firstName)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	var lastC *string
	if lastName != "" {
		c, err := vault.Encrypt(lastName)
		if err != nil {
			authEnvErr(w, 500, "server_error", "Could not create profile")
			return
		}
		lastC = &c
	}
	dobC, err := vault.Encrypt(dob)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	var statusC *string
	if strings.TrimSpace(status) != "" {
		c, err := vault.Encrypt(status) // Node encrypts the UNtrimmed status
		if err != nil {
			authEnvErr(w, 500, "server_error", "Could not create profile")
			return
		}
		statusC = &c
	}
	phoneHash, err := authDiscoveryPhoneHash(phone)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}

	var userID string
	if resumeID != "" {
		// Same person, second attempt: keep the row, take the details as typed now.
		err = db.Pool.QueryRow(ctx,
			`UPDATE users SET
			   first_name_cipher = $1, last_name_cipher = $2, dob_cipher = $3, status_cipher = $4,
			   photo_url = COALESCE($5, photo_url), email_verified_at = NOW(), updated_at = NOW()
			 WHERE id = $6 AND onboarding_complete = FALSE AND is_deleted = FALSE
			 RETURNING id`,
			firstC, lastC, dobC, statusC, profilePicUrl, resumeID).Scan(&userID)
		if err != nil {
			if db.NoRows(err) { // finished elsewhere between the two statements
				authEnvErr(w, http.StatusConflict, "already_exists", "An account already exists for this email or mobile")
			} else {
				authEnvErr(w, 500, "server_error", "Could not create profile")
			}
			return
		}
	} else {
		err = db.Pool.QueryRow(ctx,
			`INSERT INTO users
		       (email_lookup, phone_lookup, email_cipher, phone_cipher,
		        first_name_cipher, last_name_cipher, dob_cipher, status_cipher,
		        photo_url, phone_hash, auth_provider, email_verified_at, onboarding_complete)
		     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'google',NOW(),FALSE)
		     RETURNING id`,
			el, pl, emailC, phoneC, firstC, lastC, dobC, statusC,
			profilePicUrl, phoneHash).Scan(&userID)
		if err != nil {
			authEnvErr(w, 500, "server_error", "Could not create profile")
			return
		}
	}
	// Proof, for the two steps that follow, that this caller is the one who
	// verified the email and created (or resumed) this account.
	ticket, err := vault.SignTicket("onboard:"+userID, authOnboardTicketTTLSec)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not create profile")
		return
	}
	httpx.JSON(w, 200, map[string]any{"userId": userID, "onboardTicket": ticket, "resumed": resumeID != ""})
}

// ── Finishing sign-up: who may set the first MPIN / recovery answers ───
//
// /auth/security-questions/save and /auth/mpin/set are called before the user
// has any token, so they take a bare userId. They used to accept ANY userId —
// including a finished account's — which let whoever knew a user's id replace
// that person's MPIN and recovery answers and then sign in as them. They now
// work only while sign-up is unfinished, and only for the caller holding the
// onboarding ticket /auth/profile/init issued. (A finished account changes its
// MPIN through /auth/security-questions/verify → /auth/mpin/recover.)

const authOnboardTicketTTLSec = 3600

// authOnboardGate writes the refusal and returns false when the caller may not
// finish setting up userID.
func authOnboardGate(w http.ResponseWriter, r *http.Request, userID, ticket, failMsg string) bool {
	var done, fresh bool
	err := db.Pool.QueryRow(r.Context(),
		`SELECT onboarding_complete,
		        COALESCE(email_verified_at > NOW() - INTERVAL '30 minutes', FALSE)
		   FROM users WHERE id = $1 AND is_deleted = FALSE`, userID).Scan(&done, &fresh)
	if err != nil {
		if db.NoRows(err) {
			authEnvErr(w, 404, "not_found", "User not found")
		} else {
			authEnvErr(w, 500, "server_error", failMsg)
		}
		return false
	}
	if done {
		authEnvErr(w, 403, "already_set_up", "This account is already set up. Sign in, or use Forgot MPIN to change it.")
		return false
	}
	if ticket != "" {
		if !vault.VerifyTicket(ticket, "onboard:"+userID) {
			authEnvErr(w, 401, "onboard_ticket_invalid", "Your sign-up session expired. Please start again.")
			return false
		}
		return true
	}
	// App builds released before the ticket existed send none. For them the
	// proof is weaker: /auth/profile/init must have verified this account's
	// email within the last 30 minutes (those builds call the three steps back
	// to back), so an old or abandoned account can't be claimed this way. Set
	// VAULTCHAT_REQUIRE_ONBOARD_TICKET=1 once those builds are retired to close
	// that half-hour window too.
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("VAULTCHAT_REQUIRE_ONBOARD_TICKET"))); v == "1" || v == "true" {
		authEnvErr(w, 401, "onboard_ticket_required", "Please update VaultChat to finish signing up.")
		return false
	}
	if !fresh {
		authEnvErr(w, 401, "onboard_ticket_required", "Your sign-up session expired. Please start again.")
		return false
	}
	return true
}

// ── POST /auth/security-questions/save ─────────────────────────────────

type authAnswerBody struct {
	QuestionCode any `json:"questionCode"`
	Answer       any `json:"answer"`
}

func authSecurityQuestionsSave(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		UserID        any              `json:"userId"`
		Answers       []authAnswerBody `json:"answers"`
		OnboardTicket any              `json:"onboardTicket"`
	}
	_ = httpx.Body(r, &b)
	userID := authUserID(b.UserID)
	if userID == "" || b.Answers == nil || len(b.Answers) != 5 {
		authEnvErr(w, 400, "bad_request", "Exactly 5 answers required")
		return
	}
	codes := map[string]bool{}
	for _, a := range b.Answers {
		codes[authStr(a.QuestionCode)] = true
	}
	if len(codes) != 5 {
		authEnvErr(w, 400, "duplicate_question", "Questions must be unique")
		return
	}
	for c := range codes {
		if !authSecurityQuestionCodes[c] {
			authEnvErr(w, 400, "invalid_question", "Unknown question code")
			return
		}
	}
	for _, a := range b.Answers {
		if len([]rune(vault.NormalizeAnswer(authStr(a.Answer)))) < 2 {
			authEnvErr(w, 400, "answer_too_short", "Each answer needs at least 2 characters")
			return
		}
	}
	if !authOnboardGate(w, r, userID, authStr(b.OnboardTicket), "Could not save security questions") {
		return
	}

	hashes := make([]string, len(b.Answers))
	for i, a := range b.Answers {
		hash, err := vault.HashSecret(vault.NormalizeAnswer(authStr(a.Answer)))
		if err != nil {
			authEnvErr(w, 500, "server_error", "Could not save security questions")
			return
		}
		hashes[i] = hash
	}
	finished := false
	err := authTx(ctx, func(tx pgx.Tx) error {
		// Hold the user row: /auth/mpin/set updates it to finish the account, so
		// the two cannot interleave and answers are never written to an account
		// that has just been finished.
		var id string
		err := tx.QueryRow(ctx,
			`SELECT id FROM users
			  WHERE id = $1 AND onboarding_complete = FALSE AND is_deleted = FALSE FOR UPDATE`,
			userID).Scan(&id)
		if db.NoRows(err) {
			finished = true
			return nil
		}
		if err != nil {
			return err
		}
		// Replace, not merge. A second attempt that picked different questions
		// used to leave the first attempt's answers valid for recovery as well,
		// and all five are written or none.
		if _, err := tx.Exec(ctx, `DELETE FROM user_security_questions WHERE user_id = $1`, userID); err != nil {
			return err
		}
		for i, a := range b.Answers {
			if _, err := tx.Exec(ctx,
				`INSERT INTO user_security_questions (user_id, question_code, answer_hash)
				 VALUES ($1, $2, $3)`,
				userID, authStr(a.QuestionCode), hashes[i]); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not save security questions")
		return
	}
	if finished {
		authEnvErr(w, 403, "already_set_up", "This account is already set up. Sign in, or use Forgot MPIN to change it.")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/mpin/set ────────────────────────────────────────────────

func authMpinSet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		UserID        any `json:"userId"`
		Mpin          any `json:"mpin"`
		OnboardTicket any `json:"onboardTicket"`
	}
	_ = httpx.Body(r, &b)
	userID := authUserID(b.UserID)
	mpin := authStr(b.Mpin)
	if userID == "" {
		authEnvErr(w, 400, "bad_request", "userId required")
		return
	}
	if authIsWeakMpin(mpin) {
		authEnvErr(w, 400, "weak_mpin", "Choose a less predictable MPIN")
		return
	}
	if !authOnboardGate(w, r, userID, authStr(b.OnboardTicket), "Could not set MPIN") {
		return
	}

	hash, err := vault.HashSecret(mpin)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not set MPIN")
		return
	}
	// The WHERE repeats the gate so two racing calls cannot both set it.
	tag, err := db.Pool.Exec(ctx,
		`UPDATE users SET mpin_hash = $1, onboarding_complete = TRUE, updated_at = NOW()
		  WHERE id = $2 AND onboarding_complete = FALSE AND is_deleted = FALSE`,
		hash, userID)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not set MPIN")
		return
	}
	if tag.RowsAffected() == 0 {
		authEnvErr(w, 403, "already_set_up", "This account is already set up. Sign in, or use Forgot MPIN to change it.")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/mpin/verify ─────────────────────────────────────────────

func authMpinVerify(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		UserID any `json:"userId"`
		Mpin   any `json:"mpin"`
	}
	_ = httpx.Body(r, &b)
	userID := authUserID(b.UserID)
	mpin := authStr(b.Mpin)
	if userID == "" || mpin == "" {
		authEnvErr(w, 400, "bad_request", "userId and mpin required")
		return
	}
	ip := authClientIP(r)

	// Per address as well as per account: five tries on each of many accounts
	// is otherwise unlimited. Skipped when the caller's own address is unknown
	// (only a proxy's is visible) — that would be one bucket for everybody.
	if a := net.ParseIP(ip); a != nil && !a.IsLoopback() && !a.IsPrivate() {
		if g := redisx.Consume(ctx, "mpin-ip:"+ip, 60, 900); !g.Allowed {
			authEnvErr(w, 429, "rate_limited", "Too many attempts. Please wait a few minutes and try again.")
			return
		}
	}
	gate := redisx.Consume(ctx, "mpin:"+userID, authGuessLimit, authGuessWindowSec)
	if !gate.Allowed {
		authLockedErr(w, gate.ResetInSec)
		return
	}

	user := &authUserRow{}
	err := db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE id = $1 AND is_deleted = FALSE`,
		userID).Scan(user.fields()...)
	if err != nil {
		if db.NoRows(err) {
			authEnvErr(w, 401, "invalid_mpin", "Incorrect MPIN")
		} else {
			authEnvErr(w, 500, "server_error", "Verification failed")
		}
		return
	}
	attempt, locked, wait, err := authBeginGuess(ctx, userID, ip, "mpin")
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	if locked {
		authLockedErr(w, wait)
		return
	}
	if user.MpinHash == nil || *user.MpinHash == "" || !vault.VerifySecret(mpin, *user.MpinHash) {
		authEnvErr(w, 401, "invalid_mpin", "Incorrect MPIN")
		return
	}
	authGuessOK(ctx, attempt)

	redisx.Reset(ctx, "mpin:"+userID)
	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	httpx.JSON(w, 200, authTokenPair{access, refresh})
}

// ── GET /auth/security-questions/{userId} ──────────────────────────────

func authSecurityQuestionsGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	// Which questions a person chose is not public: the id comes from
	// /auth/lookup, so this is limited the same way that is.
	if g := redisx.Consume(ctx, "auth-ip:"+authClientIP(r), 20, 60); !g.Allowed {
		authEnvErr(w, 429, "rate_limited", "Too many requests")
		return
	}
	userID := authUserID(r.PathValue("userId"))
	if userID == "" {
		authEnvErr(w, 400, "bad_request", "userId required")
		return
	}
	rows, err := db.Pool.Query(ctx,
		`SELECT question_code FROM user_security_questions WHERE user_id = $1 ORDER BY created_at`,
		userID)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not load questions")
		return
	}
	defer rows.Close()
	questions := []string{}
	for rows.Next() {
		var q string
		if err := rows.Scan(&q); err != nil {
			authEnvErr(w, 500, "server_error", "Could not load questions")
			return
		}
		questions = append(questions, q)
	}
	if rows.Err() != nil {
		authEnvErr(w, 500, "server_error", "Could not load questions")
		return
	}
	httpx.JSON(w, 200, map[string]any{"questions": questions})
}

// ── POST /auth/security-questions/verify ───────────────────────────────

// The refusal used to say how many answers were right ("got 1"). Sent one
// answer at a time, that confirmed each answer on its own, so the three needed
// could be guessed separately instead of together.
const authAnswersNoMatch = "Those answers don't match. At least 3 must be correct."

func authSecurityQuestionsVerify(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		UserID  any              `json:"userId"`
		Answers []authAnswerBody `json:"answers"`
	}
	_ = httpx.Body(r, &b)
	userID := authUserID(b.UserID)
	// One answer per question, so never more answers than there are questions.
	if userID == "" || len(b.Answers) == 0 || len(b.Answers) > len(authSecurityQuestionCodes) {
		authEnvErr(w, 400, "bad_request", "answers required")
		return
	}

	gate := redisx.Consume(ctx, "recover:"+userID, authGuessLimit, authGuessWindowSec)
	if !gate.Allowed {
		authLockedErr(w, gate.ResetInSec)
		return
	}

	rows, err := db.Pool.Query(ctx,
		`SELECT question_code, answer_hash FROM user_security_questions WHERE user_id = $1`, userID)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	byCode := map[string]string{}
	for rows.Next() {
		var code, hash string
		if err := rows.Scan(&code, &hash); err != nil {
			rows.Close()
			authEnvErr(w, 500, "server_error", "Verification failed")
			return
		}
		byCode[code] = hash
	}
	rows.Close()

	if len(byCode) == 0 {
		// No such user, or no questions saved: nothing to check or to lock.
		authEnvErr(w, 401, "insufficient_answers", authAnswersNoMatch)
		return
	}
	attempt, locked, wait, err := authBeginGuess(ctx, userID, authClientIP(r), "recover")
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	if locked {
		authLockedErr(w, wait)
		return
	}

	// Each QUESTION counts once. Counting each entry let one known answer, sent
	// three times, pass as "three correct" — and a single request carry any
	// number of guesses at the same question.
	correct := 0
	seen := map[string]bool{}
	for _, a := range b.Answers {
		code := authStr(a.QuestionCode)
		h, found := byCode[code]
		if !found || seen[code] {
			continue
		}
		seen[code] = true
		if vault.VerifySecret(vault.NormalizeAnswer(authStr(a.Answer)), h) {
			correct++
		}
	}
	if correct < 3 {
		authEnvErr(w, 401, "insufficient_answers", authAnswersNoMatch)
		return
	}
	authGuessOK(ctx, attempt)
	redisx.Reset(ctx, "recover:"+userID)
	ticket, err := vault.SignTicket("recover:"+userID, 900)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Verification failed")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true, "recoveryTicket": ticket})
}

// ── POST /auth/mpin/recover ────────────────────────────────────────────

func authMpinRecover(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var b struct {
		UserID         any `json:"userId"`
		RecoveryTicket any `json:"recoveryTicket"`
		Mpin           any `json:"mpin"`
	}
	_ = httpx.Body(r, &b)
	userID := authUserID(b.UserID)
	mpin := authStr(b.Mpin)
	if userID == "" {
		authEnvErr(w, 400, "bad_request", "userId required")
		return
	}
	if !vault.VerifyTicket(authStr(b.RecoveryTicket), "recover:"+userID) {
		authEnvErr(w, 401, "not_verified", "Answer your security questions first")
		return
	}
	if authIsWeakMpin(mpin) {
		authEnvErr(w, 400, "weak_mpin", "Choose a less predictable MPIN")
		return
	}

	user := &authUserRow{}
	err := db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE id = $1 AND is_deleted = FALSE`,
		userID).Scan(user.fields()...)
	if err != nil {
		if db.NoRows(err) {
			authEnvErr(w, 404, "not_found", "User not found")
		} else {
			authEnvErr(w, 500, "server_error", "Could not reset MPIN")
		}
		return
	}

	hash, err := vault.HashSecret(mpin)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not reset MPIN")
		return
	}
	// An account that has recovery answers and now an MPIN is a finished one.
	// Leaving onboarding_complete false (a sign-up that stopped after the answers
	// were saved) kept /auth/mpin/set and security-questions/save open on it.
	if _, err := db.Pool.Exec(ctx,
		`UPDATE users SET mpin_hash = $1, onboarding_complete = TRUE, updated_at = NOW() WHERE id = $2`,
		hash, userID); err != nil {
		authEnvErr(w, 500, "server_error", "Could not reset MPIN")
		return
	}
	redisx.Reset(ctx, "mpin:"+userID) // clear any verify-lockout
	access, refresh, err := authIssueTokens(ctx, r, user.ID, user.Email)
	if err != nil {
		authEnvErr(w, 500, "server_error", "Could not reset MPIN")
		return
	}
	httpx.JSON(w, 200, authTokenPair{access, refresh})
}

// ── POST /auth/profile/photo (JWT) ─────────────────────────────────────

func authProfilePhoto(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := httpx.UserFrom(r)
	var b struct {
		PhotoID  any `json:"photoId"`
		PhotoKey any `json:"photoKey"`
	}
	_ = httpx.Body(r, &b)
	photoID := authStrIfTruthy(b.PhotoID)
	photoKey := authStrIfTruthy(b.PhotoKey)
	var keyCipher *string
	if photoID != nil && photoKey != nil {
		c, err := vault.Encrypt(*photoKey)
		if err != nil {
			authEnvErr(w, 500, "server_error", "Could not save photo")
			return
		}
		keyCipher = &c
	}
	if _, err := db.Pool.Exec(ctx,
		`UPDATE users SET photo_url = $1, photo_key_cipher = $2, updated_at = NOW() WHERE id = $3`,
		photoID, keyCipher, user.ID); err != nil {
		authEnvErr(w, 500, "server_error", "Could not save photo")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── POST /auth/mfa/configure (JWT) ─────────────────────────────────────

func authMfaConfigure(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := httpx.UserFrom(r)
	var b struct {
		MfaEnabled any `json:"mfaEnabled"`
	}
	_ = httpx.Body(r, &b)
	if _, err := db.Pool.Exec(ctx,
		`UPDATE users SET mfa_enabled = $1, updated_at = NOW() WHERE id = $2`,
		authTruthy(b.MfaEnabled), user.ID); err != nil {
		authEnvErr(w, 500, "server_error", "Could not update MFA")
		return
	}
	httpx.JSON(w, 200, map[string]any{"ok": true})
}

// ── GET /auth/profile (JWT) ────────────────────────────────────────────

func authProfileGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := httpx.UserFrom(r)
	u := &authUserRow{}
	err := db.Pool.QueryRow(ctx,
		`SELECT `+authUserCols+` FROM users WHERE id = $1 AND is_deleted = FALSE`,
		user.ID).Scan(u.fields()...)
	if err != nil {
		if db.NoRows(err) {
			authEnvErr(w, 404, "not_found", "User not found")
		} else {
			authEnvErr(w, 500, "server_error", "Could not load profile")
		}
		return
	}
	photo := u.PhotoURL
	if photo != nil && *photo == "" {
		photo = nil // Node's `r.photo_url || null`
	}
	httpx.JSON(w, 200, struct {
		UserID             string  `json:"userId"`
		Email              *string `json:"email"`
		Phone              *string `json:"phone"`
		FirstName          *string `json:"firstName"`
		LastName           *string `json:"lastName"`
		DOB                *string `json:"dob"`
		Status             *string `json:"status"`
		ProfilePicUrl      *string `json:"profilePicUrl"`
		MfaEnabled         bool    `json:"mfaEnabled"`
		OnboardingComplete bool    `json:"onboardingComplete"`
	}{
		u.ID,
		authSafeDecrypt(u.EmailCipher),
		authSafeDecrypt(u.PhoneCipher),
		authSafeDecrypt(u.FirstNameCipher),
		authSafeDecrypt(u.LastNameCipher),
		authSafeDecrypt(u.DOBCipher),
		authSafeDecrypt(u.StatusCipher),
		photo,
		u.MfaEnabled,
		u.OnboardingComplete,
	})
}
