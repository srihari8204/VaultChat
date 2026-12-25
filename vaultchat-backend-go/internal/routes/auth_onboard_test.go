// auth_onboard_test.go — ways into an account that the MPIN and the recovery
// answers are supposed to close. Same scratch database as
// auth_onboarding_flow_test.go (CALL_TEST_DB=1 and DB_*); Redis is not needed,
// ConsumeSecure falls back to its in-process limiter.
package routes

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/vault"
)

// authGateAccount creates a finished account and returns its id.
func authGateAccount(ctx context.Context, t *testing.T, tag, phone string) (id, ticket string, codes []string) {
	t.Helper()
	email := onboardMarker + "-" + tag + "@example.com"
	onboardCleanup(ctx, t, email)
	t.Cleanup(func() { onboardCleanup(ctx, t, email) })
	pl, err := vault.PhoneLookup(phone)
	if err != nil {
		t.Fatal(err)
	}
	tk, err := vault.SignTicket(pl, 900)
	if err != nil {
		t.Fatal(err)
	}
	code, res := post(authProfileInit, map[string]any{
		"email": email, "phone": phone, "phoneTicket": tk, "firstName": "Gate", "dob": "1990-01-01",
	})
	if code != 200 {
		t.Fatalf("profile/init: %d %v", code, res)
	}
	id, _ = res["userId"].(string)
	ticket, _ = res["setupTicket"].(string)
	codes = onboardFirstFiveQuestionCodes(t)
	answers := []map[string]any{}
	for _, c := range codes {
		answers = append(answers, map[string]any{"questionCode": c, "answer": "answer-" + c})
	}
	if code, res := post(authSecurityQuestionsSave, map[string]any{"userId": id, "setupTicket": ticket, "answers": answers}); code != 200 {
		t.Fatalf("questions: %d %v", code, res)
	}
	if code, res := post(authMpinSet, map[string]any{"userId": id, "setupTicket": ticket, "mpin": "246813"}); code != 200 {
		t.Fatalf("mpin: %d %v", code, res)
	}
	return id, ticket, codes
}

// Postgres reads one uuid in many spellings. Each must draw on the SAME five
// guesses, or the MPIN and the recovery answers can be guessed without limit.
func TestAuthGuessLimitIgnoresHowTheIDIsSpelled(t *testing.T) {
	ctx := onboardSkip(t)
	id, _, codes := authGateAccount(ctx, t, "spelling", "+919000000011")
	spellings := []string{id, strings.ToUpper(id), " " + id + " ", strings.ToUpper(id[:8]) + id[8:], strings.ToUpper(id[:4]) + id[4:]}
	for i, s := range spellings {
		if code, _ := post(authMpinVerify, map[string]any{"userId": s, "mpin": "000000"}); code != 401 {
			t.Fatalf("wrong MPIN %d: want 401, got %d", i, code)
		}
	}
	if code, _ := post(authMpinVerify, map[string]any{"userId": strings.ToUpper(id[24:]) + id, "mpin": "246813"}); code != 400 {
		t.Errorf("not a user id: want 400, got %d", code)
	}
	for _, s := range []string{id, strings.ToUpper(id), id[:24] + strings.ToUpper(id[24:]), "{" + id + "}", strings.ReplaceAll(id, "-", "")} {
		if code, _ := post(authMpinVerify, map[string]any{"userId": s, "mpin": "246813"}); code == 200 {
			t.Errorf("sixth try spelled %q got in — the lockout was bypassed", s)
		}
	}
	one := []map[string]any{{"questionCode": codes[0], "answer": "wrong"}}
	for i, s := range spellings {
		if code, _ := post(authSecurityQuestionsVerify, map[string]any{"userId": s, "answers": one}); code != 401 {
			t.Fatalf("wrong answer %d: want 401, got %d", i, code)
		}
	}
	if code, _ := post(authSecurityQuestionsVerify, map[string]any{"userId": strings.ToUpper(id), "answers": one}); code != 423 {
		t.Errorf("sixth recovery try: want 423, got %d", code)
	}
}

// Knowing ONE answer must not be enough, and a refusal must not say how close
// the guess was.
func TestAuthRecoveryCountsEachQuestionOnce(t *testing.T) {
	ctx := onboardSkip(t)
	id, _, codes := authGateAccount(ctx, t, "answers", "+919000000012")
	right := func(i int) map[string]any {
		return map[string]any{"questionCode": codes[i], "answer": "answer-" + codes[i]}
	}
	refused := func(what string, answers ...map[string]any) string {
		t.Helper()
		code, res := post(authSecurityQuestionsVerify, map[string]any{"userId": id, "answers": answers})
		if code != 401 || res["recoveryTicket"] != nil {
			t.Fatalf("%s: want 401 and no ticket, got %d %v", what, code, res)
		}
		e, _ := res["error"].(map[string]any)
		m, _ := e["message"].(string)
		return m
	}
	none := refused("no right answer", map[string]any{"questionCode": codes[0], "answer": "nope"})
	thrice := refused("one right answer sent three times", right(0), right(0), right(0))
	two := refused("two right answers", right(0), right(1))
	if none != thrice || none != two {
		t.Errorf("the refusal says how many were right: %q / %q / %q", none, thrice, two)
	}
	many := []map[string]any{}
	for i := 0; i < 40; i++ {
		many = append(many, map[string]any{"questionCode": codes[0], "answer": "guess"})
	}
	if code, _ := post(authSecurityQuestionsVerify, map[string]any{"userId": id, "answers": many}); code != 400 {
		t.Errorf("40 answers in one request: want 400, got %d", code)
	}
	// The owner still gets in with three.
	code, res := post(authSecurityQuestionsVerify, map[string]any{"userId": id, "answers": []map[string]any{right(0), right(1), right(2)}})
	if code != 200 || res["recoveryTicket"] == nil {
		t.Fatalf("three right answers: %d %v", code, res)
	}
	if code, out := post(authMpinRecover, map[string]any{"userId": id, "recoveryTicket": res["recoveryTicket"], "mpin": "371592"}); code != 200 || out["accessToken"] == nil {
		t.Fatalf("mpin/recover: %d %v", code, out)
	}
}

// Sign-up tried twice with different questions: only the second set may recover
// the account.
func TestAuthQuestionsAreReplacedNotMerged(t *testing.T) {
	ctx := onboardSkip(t)
	id, ticket, codes := authGateAccount(ctx, t, "replace", "+919000000013")
	used := map[string]bool{}
	for _, c := range codes {
		used[c] = true
	}
	next := codes[:4]
	for c := range authSecurityQuestionCodes {
		if !used[c] {
			next = append(append([]string{}, next...), c)
			break
		}
	}
	answers := []map[string]any{}
	for _, c := range next {
		answers = append(answers, map[string]any{"questionCode": c, "answer": "second " + c})
	}
	if code, res := post(authSecurityQuestionsSave, map[string]any{"userId": id, "setupTicket": ticket, "answers": answers}); code != 200 {
		t.Fatalf("second save: %d %v", code, res)
	}
	var n, stale int
	if err := db.Pool.QueryRow(ctx,
		`SELECT COUNT(*), COUNT(*) FILTER (WHERE question_code = $2) FROM user_security_questions WHERE user_id = $1`,
		id, codes[4]).Scan(&n, &stale); err != nil {
		t.Fatal(err)
	}
	if n != 5 || stale != 0 {
		t.Errorf("after the second save: %d questions, dropped one still there: %d", n, stale)
	}
}

// Signing out must end THAT session however many others exist, and give it no
// grace window; a row from before token_lookup must be found as well.
func TestAuthLogoutRevokesItsOwnSession(t *testing.T) {
	ctx := onboardSkip(t)
	id, _, _ := authGateAccount(ctx, t, "logout", "+919000000014")
	signIn := func() string {
		code, out := post(authMpinVerify, map[string]any{"userId": id, "mpin": "246813"})
		if code != 200 {
			t.Fatalf("sign-in: %d %v", code, out)
		}
		s, _ := out["refreshToken"].(string)
		return s
	}
	mine, legacy, other := signIn(), signIn(), signIn()
	if _, err := db.Pool.Exec(ctx, `UPDATE refresh_tokens SET token_lookup = NULL WHERE token_lookup = $1`, authRefreshLookup(legacy)); err != nil {
		t.Fatal(err)
	}
	// Enough other live sessions to fill the old 500-row page several times.
	if _, err := db.Pool.Exec(ctx,
		`INSERT INTO refresh_tokens (user_id, token_hash, expires_at, token_lookup)
		 SELECT $1, 'filler-' || g, NOW() + INTERVAL '1 day', 'filler-' || g FROM generate_series(1, 2000) g`, id); err != nil {
		t.Fatal(err)
	}
	for name, tok := range map[string]string{"new row": mine, "legacy row": legacy} {
		if code, _ := post(authLogout, map[string]any{"refreshToken": tok}); code != 200 {
			t.Fatalf("logout (%s): %d", name, code)
		}
		if code, _ := post(authRefresh, map[string]any{"refreshToken": tok}); code != 401 {
			t.Errorf("%s: the refresh token still works after sign-out (%d)", name, code)
		}
	}
	if code, _ := post(authRefresh, map[string]any{"refreshToken": other}); code != 200 {
		t.Errorf("signing out one session ended another (%d)", code)
	}
}

// The app erases the account from the phone when its session was REVOKED. A token
// that was only used up (lost answer) or too old must be told apart.
func TestAuthRefreshSaysWhenNobodyRevokedTheSession(t *testing.T) {
	ctx := onboardSkip(t)
	id, _, _ := authGateAccount(ctx, t, "refresh", "+919000000015")
	signIn := func() string {
		code, out := post(authMpinVerify, map[string]any{"userId": id, "mpin": "246813"})
		if code != 200 {
			t.Fatalf("sign-in: %d %v", code, out)
		}
		s, _ := out["refreshToken"].(string)
		return s
	}
	refresh := func(tok string) (int, string, string) {
		code, out := post(authRefresh, map[string]any{"refreshToken": tok})
		reason, _ := out["reason"].(string)
		next, _ := out["refreshToken"].(string)
		return code, reason, next
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if tag, err := db.Pool.Exec(ctx, q, args...); err != nil || tag.RowsAffected() == 0 {
			t.Fatalf("%s: %v (%d rows)", q, err, tag.RowsAffected())
		}
	}
	// Age one token's rotation AND its replacement past the 30 s grace window.
	age := func(tok, next string) {
		exec(`UPDATE refresh_tokens SET revoked_at = revoked_at - INTERVAL '5 minutes' WHERE token_lookup = $1`, authRefreshLookup(tok))
		exec(`UPDATE refresh_tokens SET created_at = created_at - INTERVAL '5 minutes' WHERE token_lookup = $1`, authRefreshLookup(next))
	}

	lost := signIn()
	code, _, next := refresh(lost)
	if code != 200 {
		t.Fatalf("first refresh: %d", code)
	}
	age(lost, next)
	if code, reason, _ := refresh(lost); code != 401 || reason != "rotated" {
		t.Errorf("answer lost: want 401 rotated, got %d %q", code, reason)
	}
	// The user signs that phone out from another device: now it IS a revocation.
	exec(`UPDATE refresh_tokens SET revoked_at = NOW(), revoked_reason = 'revoked' WHERE token_lookup = $1`, authRefreshLookup(next))
	if code, reason, _ := refresh(lost); code != 401 || reason != "" {
		t.Errorf("replacement revoked: want a plain 401, got %d %q", code, reason)
	}

	old := signIn()
	exec(`UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 day' WHERE token_lookup = $1`, authRefreshLookup(old))
	if code, reason, _ := refresh(old); code != 401 || reason != "expired" {
		t.Errorf("too old: want 401 expired, got %d %q", code, reason)
	}
	gone := signIn()
	exec(`UPDATE refresh_tokens SET revoked_at = NOW(), revoked_reason = 'revoked' WHERE token_lookup = $1`, authRefreshLookup(gone))
	if code, reason, _ := refresh(gone); code != 401 || reason != "" {
		t.Errorf("revoked: want a plain 401, got %d %q", code, reason)
	}
	if code, reason, _ := refresh("never-issued"); code != 401 || reason != "" {
		t.Errorf("unknown token: want a plain 401, got %d %q", code, reason)
	}
}

// The email code: five guesses per ADDRESS, wherever they come from. A new
// connection for every guess must not buy more, and one address being locked must
// not lock the next.
func TestAuthEmailCodeGuessesAreLimitedPerAddress(t *testing.T) {
	ctx := onboardSkip(t)
	target, other := onboardMarker+"-codes@example.com", onboardMarker+"-codes2@example.com"
	hash, err := authHashOTP("482913")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range []string{target, other} {
		if _, err := db.Pool.Exec(ctx,
			`INSERT INTO otp_codes (email, code_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`, e, hash); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM otp_codes WHERE email IN ($1, $2)`, target, other) })
	try := func(email, code string, from int) int {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/", strings.NewReader(fmt.Sprintf(`{"email":%q,"code":%q}`, email, code)))
		r.RemoteAddr = fmt.Sprintf("198.51.100.%d:4000", from)
		authOnboardVerifyOtp(w, r)
		return w.Code
	}
	for i := 1; i <= 5; i++ {
		if code := try(target, "000000", i); code != 401 {
			t.Fatalf("wrong code %d: want 401, got %d", i, code)
		}
	}
	if code := try(strings.ToUpper(target), "482913", 6); code != 423 {
		t.Errorf("sixth try from a sixth address, right code: want 423, got %d", code)
	}
	if code := try(other, "482913", 1); code != 200 {
		t.Errorf("another person's code: want 200, got %d", code)
	}
}

// Without a configured client id the audience cannot be checked, so the token
// proves nothing about THIS app. Needs neither a database nor the network.
func TestAuthGoogleRefusesWithoutAnAudience(t *testing.T) {
	t.Setenv("GOOGLE_WEB_CLIENT_ID", "")
	if code, out := post(authGoogle, map[string]any{"idToken": "x"}); code != 500 || out["accessToken"] != nil {
		t.Errorf("no client id configured: want 500, got %d %v", code, out)
	}
}
