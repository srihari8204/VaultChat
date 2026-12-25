package routes

// Who may finish a sign-up. /auth/mpin/set and /auth/security-questions/save
// take a bare userId (the caller has no token yet); they once accepted ANY
// userId, so knowing a user's id was enough to replace their MPIN and recovery
// answers and sign in as them. This pins the gate that replaced that.
//
// Runs against a scratch database with the migrations applied:
//
//	AUTH_TEST_DB=1 DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	VAULTCHAT_LOOKUP_PEPPER=… VAULTCHAT_MASTER_KEY=<64 hex> go test ./internal/routes -run 'TestOnboardGate|TestAuth'
//
// The TestAuth… tests below it cover the other ways into an account from this
// file: MPIN and recovery lockout (with no Redis — the limiter there fails
// open), recovery answers, the sign-up email code, and the older OTP routes.
// TestAuthClientIP and TestAuthUserID need no database.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/vault"
)

func onbPost(t *testing.T, mux *http.ServeMux, path string, body map[string]any) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest("POST", path, strings.NewReader(string(raw)))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func onbErrCode(res map[string]any) string {
	if e, ok := res["error"].(map[string]any); ok {
		s, _ := e["code"].(string)
		return s
	}
	return ""
}

func TestOnboardGate(t *testing.T) {
	if os.Getenv("AUTH_TEST_DB") != "1" {
		t.Skip("set AUTH_TEST_DB=1, DB_*, VAULTCHAT_LOOKUP_PEPPER and VAULTCHAT_MASTER_KEY to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Setenv("VAULTCHAT_REQUIRE_ONBOARD_TICKET", "")

	mux := http.NewServeMux()
	RegisterAuth(mux)

	stamp := time.Now().UnixNano()
	var made []string
	t.Cleanup(func() {
		for _, id := range made {
			_, _ = db.Pool.Exec(ctx, `DELETE FROM user_security_questions WHERE user_id = $1`, id)
			_, _ = db.Pool.Exec(ctx, `DELETE FROM auth_attempts WHERE user_id = $1`, id)
			_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, id)
		}
	})

	answers := []map[string]any{
		{"questionCode": "first_pet", "answer": "rex"},
		{"questionCode": "mother_maiden", "answer": "rao"},
		{"questionCode": "birth_city", "answer": "pune"},
		{"questionCode": "primary_school", "answer": "st marys"},
		{"questionCode": "first_car", "answer": "alto"},
	}
	const pin = "482915"

	// create starts a sign-up the way the app does and returns (userId, ticket).
	create := func(n int) (string, string, map[string]any) {
		t.Helper()
		email := fmt.Sprintf("onb%d_%d@example.com", n, stamp)
		phone := fmt.Sprintf("+9198%08d", (stamp/1000+int64(n))%100000000)
		el, err := vault.EmailLookup(email)
		if err != nil {
			t.Fatalf("email lookup: %v", err)
		}
		et, err := vault.SignTicket(el, 600)
		if err != nil {
			t.Fatalf("email ticket: %v", err)
		}
		body := map[string]any{"email": email, "phone": phone, "emailTicket": et,
			"firstName": "Test", "lastName": "User", "dob": "1990-01-01", "status": ""}
		code, res := onbPost(t, mux, "/auth/profile/init", body)
		if code != 200 {
			t.Fatalf("profile/init: %d %v", code, res)
		}
		id, _ := res["userId"].(string)
		ticket, _ := res["onboardTicket"].(string)
		if id == "" || ticket == "" {
			t.Fatalf("profile/init must return userId and onboardTicket: %v", res)
		}
		made = append(made, id)
		return id, ticket, body
	}
	mpinHash := func(id string) string {
		var h *string
		if err := db.Pool.QueryRow(ctx, `SELECT mpin_hash FROM users WHERE id = $1`, id).Scan(&h); err != nil {
			t.Fatalf("read mpin_hash: %v", err)
		}
		if h == nil {
			return ""
		}
		return *h
	}

	// ── A: the normal path, then the takeover attempts against a finished account ──
	a, aTicket, aBody := create(1)
	b, bTicket, _ := create(2)

	if code, res := onbPost(t, mux, "/auth/lookup", aBody); code != 200 || res["exists"] != true || res["onboardingComplete"] != false {
		t.Fatalf("lookup of an unfinished sign-up must say onboardingComplete=false: %d %v", code, res)
	}

	// Coming back after the app was closed: the same person resumes the same row.
	if code, res := onbPost(t, mux, "/auth/profile/init", aBody); code != 200 || res["userId"] != a || res["resumed"] != true {
		t.Fatalf("an unfinished sign-up must resume, not 409: %d %v", code, res)
	}
	// …but the email alone, paired with someone else's mobile, does not.
	other := map[string]any{}
	for k, v := range aBody {
		other[k] = v
	}
	other["phone"] = "+919000000001"
	if code, res := onbPost(t, mux, "/auth/profile/init", other); code != 409 {
		t.Fatalf("same email with a different mobile must conflict: %d %v", code, res)
	}

	// A ticket is for one account only.
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": a, "mpin": pin, "onboardTicket": bTicket}); code != 401 {
		t.Fatalf("another account's ticket must be refused: %d %v", code, res)
	}
	if code, res := onbPost(t, mux, "/auth/security-questions/save", map[string]any{"userId": a, "answers": answers, "onboardTicket": "nonsense"}); code != 401 {
		t.Fatalf("a bad ticket must be refused: %d %v", code, res)
	}
	if mpinHash(a) != "" {
		t.Fatal("a refused call must not have set the MPIN")
	}

	if code, res := onbPost(t, mux, "/auth/security-questions/save", map[string]any{"userId": a, "answers": answers, "onboardTicket": aTicket}); code != 200 {
		t.Fatalf("questions with the right ticket: %d %v", code, res)
	}
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": a, "mpin": pin, "onboardTicket": aTicket}); code != 200 {
		t.Fatalf("mpin with the right ticket: %d %v", code, res)
	}
	before := mpinHash(a)
	if before == "" {
		t.Fatal("MPIN was not stored")
	}

	// The hole: a finished account, a bare userId, a new MPIN.
	for name, body := range map[string]map[string]any{
		"no ticket":          {"userId": a, "mpin": "739164"},
		"its own old ticket": {"userId": a, "mpin": "739164", "onboardTicket": aTicket},
	} {
		code, res := onbPost(t, mux, "/auth/mpin/set", body)
		if code != 403 || onbErrCode(res) != "already_set_up" {
			t.Fatalf("mpin/set on a finished account (%s) must be 403 already_set_up: %d %v", name, code, res)
		}
	}
	if code, res := onbPost(t, mux, "/auth/security-questions/save", map[string]any{"userId": a, "answers": answers}); code != 403 {
		t.Fatalf("questions/save on a finished account must be 403: %d %v", code, res)
	}
	if mpinHash(a) != before {
		t.Fatal("a finished account's MPIN was changed without recovery")
	}
	if code, res := onbPost(t, mux, "/auth/lookup", aBody); code != 200 || res["onboardingComplete"] != true {
		t.Fatalf("lookup of a finished account: %d %v", code, res)
	}
	if code, res := onbPost(t, mux, "/auth/profile/init", aBody); code != 409 {
		t.Fatalf("profile/init for a finished account must conflict: %d %v", code, res)
	}

	// ── B: an app build from before the ticket (sends none), mid sign-up ──
	if code, res := onbPost(t, mux, "/auth/security-questions/save", map[string]any{"userId": b, "answers": answers}); code != 200 {
		t.Fatalf("older build, sign-up in progress — questions: %d %v", code, res)
	}
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": b, "mpin": pin}); code != 200 {
		t.Fatalf("older build, sign-up in progress — mpin: %d %v", code, res)
	}

	// ── C: an abandoned sign-up cannot be claimed without the ticket ──
	c, cTicket, _ := create(3)
	if _, err := db.Pool.Exec(ctx, `UPDATE users SET email_verified_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, c); err != nil {
		t.Fatalf("age the account: %v", err)
	}
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": c, "mpin": pin}); code != 401 {
		t.Fatalf("an abandoned sign-up with no ticket must be refused: %d %v", code, res)
	}
	if mpinHash(c) != "" {
		t.Fatal("the abandoned account got an MPIN anyway")
	}
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": c, "mpin": pin, "onboardTicket": cTicket}); code != 200 {
		t.Fatalf("the ticket holder may still finish: %d %v", code, res)
	}

	// ── D: strict mode refuses every ticketless call ──
	d, dTicket, _ := create(4)
	t.Setenv("VAULTCHAT_REQUIRE_ONBOARD_TICKET", "1")
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": d, "mpin": pin}); code != 401 || onbErrCode(res) != "onboard_ticket_required" {
		t.Fatalf("strict mode, no ticket: %d %v", code, res)
	}
	if code, res := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": d, "mpin": pin, "onboardTicket": dTicket}); code != 200 {
		t.Fatalf("strict mode, with ticket: %d %v", code, res)
	}

	// Unknown user.
	if code, _ := onbPost(t, mux, "/auth/mpin/set", map[string]any{"userId": "00000000-0000-0000-0000-000000000000", "mpin": pin}); code != 404 {
		t.Fatalf("unknown user must be 404: %d", code)
	}
}

// ── shared set-up for the tests below ──────────────────────────────────

var authTestAnswers = []map[string]any{
	{"questionCode": "first_pet", "answer": "rex"},
	{"questionCode": "mother_maiden", "answer": "rao"},
	{"questionCode": "birth_city", "answer": "pune"},
	{"questionCode": "primary_school", "answer": "st marys"},
	{"questionCode": "first_car", "answer": "alto"},
}

const authTestPin = "482915"

type authTestEnv struct {
	t     *testing.T
	ctx   context.Context
	mux   *http.ServeMux
	stamp int64
	n     int
}

func authTestSetup(t *testing.T) *authTestEnv {
	t.Helper()
	if os.Getenv("AUTH_TEST_DB") != "1" {
		t.Skip("set AUTH_TEST_DB=1, DB_*, VAULTCHAT_LOOKUP_PEPPER and VAULTCHAT_MASTER_KEY to run against a scratch database")
	}
	ctx := context.Background()
	if db.Pool == nil {
		if err := db.Connect(ctx); err != nil {
			t.Fatalf("connect: %v", err)
		}
	}
	t.Setenv("VAULTCHAT_REQUIRE_ONBOARD_TICKET", "")
	t.Setenv("JWT_SECRET", "auth-test-secret")
	t.Setenv("DEV_OTP", "")
	mux := http.NewServeMux()
	RegisterAuth(mux)
	return &authTestEnv{t: t, ctx: ctx, mux: mux, stamp: time.Now().UnixNano()}
}

func (e *authTestEnv) drop(id string) {
	e.t.Cleanup(func() {
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM user_security_questions WHERE user_id = $1`, id)
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM auth_attempts WHERE user_id = $1`, id)
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM refresh_tokens WHERE user_id = $1`, id)
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM users WHERE id = $1`, id)
	})
}

// start begins a sign-up (profile/init) and returns the id, ticket and body.
func (e *authTestEnv) start() (string, string, map[string]any) {
	e.t.Helper()
	e.n++
	email := fmt.Sprintf("auth%d_%d@example.com", e.n, e.stamp)
	phone := fmt.Sprintf("+9197%08d", (e.stamp/1000+int64(e.n))%100000000)
	el, err := vault.EmailLookup(email)
	if err != nil {
		e.t.Fatalf("email lookup: %v", err)
	}
	et, err := vault.SignTicket(el, 600)
	if err != nil {
		e.t.Fatalf("email ticket: %v", err)
	}
	body := map[string]any{"email": email, "phone": phone, "emailTicket": et,
		"firstName": "Test", "lastName": "User", "dob": "1990-01-01", "status": ""}
	code, res := onbPost(e.t, e.mux, "/auth/profile/init", body)
	if code != 200 {
		e.t.Fatalf("profile/init: %d %v", code, res)
	}
	id, _ := res["userId"].(string)
	ticket, _ := res["onboardTicket"].(string)
	if id == "" || ticket == "" {
		e.t.Fatalf("profile/init must return userId and onboardTicket: %v", res)
	}
	e.drop(id)
	return id, ticket, body
}

// finished returns a fully signed-up account (answers saved, MPIN set).
func (e *authTestEnv) finished() (string, map[string]any) {
	e.t.Helper()
	id, ticket, body := e.start()
	if code, res := onbPost(e.t, e.mux, "/auth/security-questions/save", map[string]any{"userId": id, "answers": authTestAnswers, "onboardTicket": ticket}); code != 200 {
		e.t.Fatalf("questions: %d %v", code, res)
	}
	if code, res := onbPost(e.t, e.mux, "/auth/mpin/set", map[string]any{"userId": id, "mpin": authTestPin, "onboardTicket": ticket}); code != 200 {
		e.t.Fatalf("mpin: %d %v", code, res)
	}
	return id, body
}

func (e *authTestEnv) verify(id, mpin string) (int, map[string]any) {
	return onbPost(e.t, e.mux, "/auth/mpin/verify", map[string]any{"userId": id, "mpin": mpin})
}

// ── MPIN lockout: per account, with no Redis, whatever the id's spelling ──

func TestAuthMpinLockout(t *testing.T) {
	e := authTestSetup(t)
	id, _ := e.finished()

	if code, res := e.verify(id, authTestPin); code != 200 || res["accessToken"] == nil {
		t.Fatalf("the right MPIN signs in: %d %v", code, res)
	}
	// Spellings Postgres would read as the same row, but which are not the id.
	for _, odd := range []string{"{" + id + "}", strings.ReplaceAll(id, "-", ""), " " + id + "x", ""} {
		if code, _ := e.verify(odd, authTestPin); code != 400 {
			t.Fatalf("userId %q must be refused as malformed, got %d", odd, code)
		}
	}
	// Four wrong tries under the canonical id, the fifth under its upper-case
	// spelling: one account, one counter.
	for i := 0; i < 4; i++ {
		if code, res := e.verify(id, "000001"); code != 401 || onbErrCode(res) != "invalid_mpin" {
			t.Fatalf("wrong MPIN %d: %d %v", i+1, code, res)
		}
	}
	if code, res := e.verify(strings.ToUpper(id), "000001"); code != 401 {
		t.Fatalf("fifth wrong MPIN (upper-case id): %d %v", code, res)
	}
	for _, spelling := range []string{id, strings.ToUpper(id)} {
		code, res := e.verify(spelling, authTestPin)
		if code != http.StatusLocked || onbErrCode(res) != "locked" {
			t.Fatalf("after five wrong tries even the right MPIN must be locked out (id %q): %d %v", spelling, code, res)
		}
	}
	// A refused try is not counted, so the lock ends 15 minutes after the first.
	var failures int
	if err := db.Pool.QueryRow(e.ctx,
		`SELECT COUNT(*) FROM auth_attempts WHERE user_id = $1 AND attempt_type = 'mpin' AND success = FALSE`, id).Scan(&failures); err != nil {
		t.Fatal(err)
	}
	if failures != 5 {
		t.Fatalf("want exactly 5 recorded failures, got %d", failures)
	}
	// The window passes.
	if _, err := db.Pool.Exec(e.ctx,
		`UPDATE auth_attempts SET created_at = created_at - INTERVAL '16 minutes' WHERE user_id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if code, res := e.verify(id, authTestPin); code != 200 {
		t.Fatalf("after the window the right MPIN works again: %d %v", code, res)
	}
	// A success clears the count: four more wrong tries do not lock.
	for i := 0; i < 4; i++ {
		e.verify(id, "000001")
	}
	if code, res := e.verify(id, authTestPin); code != 200 {
		t.Fatalf("four wrong tries then the right one must sign in: %d %v", code, res)
	}

	// An unknown account: plain 401, nothing to lock.
	if code, res := e.verify("00000000-0000-0000-0000-000000000000", authTestPin); code != 401 {
		t.Fatalf("unknown user: %d %v", code, res)
	}
}

// A burst of parallel guesses must not each see "no failures yet".
func TestAuthMpinLockoutIsAtomic(t *testing.T) {
	e := authTestSetup(t)
	id, _ := e.finished()

	const burst = 16
	codes := make([]int, burst)
	var wg sync.WaitGroup
	for i := 0; i < burst; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i], _ = e.verify(id, fmt.Sprintf("7%05d", i))
		}(i)
	}
	wg.Wait()
	checked, lockedOut := 0, 0
	for _, c := range codes {
		switch c {
		case 401:
			checked++
		case http.StatusLocked:
			lockedOut++
		default:
			t.Fatalf("unexpected status %d in %v", c, codes)
		}
	}
	if checked != authGuessLimit || lockedOut != burst-authGuessLimit {
		t.Fatalf("a burst of %d guesses: %d were checked (want %d), %d locked out", burst, checked, authGuessLimit, lockedOut)
	}
}

// ── Recovery answers ───────────────────────────────────────────────────

func TestAuthRecoveryAnswers(t *testing.T) {
	e := authTestSetup(t)
	id, _ := e.finished()
	post := func(answers []map[string]any) (int, map[string]any) {
		return onbPost(t, e.mux, "/auth/security-questions/verify", map[string]any{"userId": id, "answers": answers})
	}
	rex := map[string]any{"questionCode": "first_pet", "answer": "Rex "}

	// The hole: ONE known answer sent three times counted as three correct.
	code1, res1 := post([]map[string]any{rex, rex, rex})
	if code1 != 401 || onbErrCode(res1) != "insufficient_answers" {
		t.Fatalf("one known answer repeated must not pass: %d %v", code1, res1)
	}
	// Many guesses at one question in a single request: only the first counts,
	// and more answers than there are questions is refused outright.
	many := []map[string]any{}
	for i := 0; i < 13; i++ {
		many = append(many, map[string]any{"questionCode": "birth_city", "answer": fmt.Sprintf("city%d", i)})
	}
	if code, _ := post(many); code != 400 {
		t.Fatalf("13 answers must be a bad request, got %d", code)
	}
	if code, res := post([]map[string]any{
		{"questionCode": "birth_city", "answer": "delhi"},
		{"questionCode": "birth_city", "answer": "pune"}, // right, but a second guess at the same question
		rex,
		{"questionCode": "mother_maiden", "answer": "rao"},
	}); code != 401 {
		t.Fatalf("a second guess at the same question must not count: %d %v", code, res)
	}
	// Two right is not enough — and the refusal must read the same as with one
	// right, or the answers could be confirmed one at a time.
	code2, res2 := post([]map[string]any{rex, {"questionCode": "mother_maiden", "answer": "rao"}, {"questionCode": "birth_city", "answer": "nope"}})
	if code2 != 401 {
		t.Fatalf("two correct answers must not pass, got %d", code2)
	}
	msg1, _ := res1["error"].(map[string]any)["message"].(string)
	msg2, _ := res2["error"].(map[string]any)["message"].(string)
	if msg1 == "" || msg1 != msg2 {
		t.Fatalf("the refusal must not say how many answers were right: %q vs %q", msg1, msg2)
	}
	// Three different right answers pass (4 failures so far, so not locked yet).
	code, res := post([]map[string]any{rex, {"questionCode": "mother_maiden", "answer": "RAO"}, {"questionCode": "birth_city", "answer": "pune"}})
	ticket, _ := res["recoveryTicket"].(string)
	if code != 200 || ticket == "" {
		t.Fatalf("three correct answers: %d %v", code, res)
	}

	// The ticket resets the MPIN — for this account only, and not a weak one.
	other, _ := e.finished()
	if code, _ := onbPost(t, e.mux, "/auth/mpin/recover", map[string]any{"userId": other, "recoveryTicket": ticket, "mpin": "739164"}); code != 401 {
		t.Fatalf("a recovery ticket for another account must be refused, got %d", code)
	}
	if code, res := onbPost(t, e.mux, "/auth/mpin/recover", map[string]any{"userId": id, "recoveryTicket": ticket, "mpin": "123123"}); code != 400 || onbErrCode(res) != "weak_mpin" {
		t.Fatalf("weak MPIN on recovery: %d %v", code, res)
	}
	if code, res := onbPost(t, e.mux, "/auth/mpin/recover", map[string]any{"userId": id, "recoveryTicket": ticket, "mpin": "739164"}); code != 200 || res["accessToken"] == nil {
		t.Fatalf("recover: %d %v", code, res)
	}
	if code, _ := e.verify(id, authTestPin); code != 401 {
		t.Fatalf("the old MPIN must stop working, got %d", code)
	}
	if code, _ := e.verify(id, "739164"); code != 200 {
		t.Fatalf("the new MPIN must work, got %d", code)
	}

	// Recovery is locked per account too: five failed attempts, then refused
	// even with the right answers.
	for i := 0; i < 5; i++ {
		if code, _ := post([]map[string]any{{"questionCode": "first_car", "answer": "wrong"}}); code != 401 {
			t.Fatalf("failed recovery attempt %d: got %d", i+1, code)
		}
	}
	if code, res := post([]map[string]any{rex, {"questionCode": "mother_maiden", "answer": "rao"}, {"questionCode": "birth_city", "answer": "pune"}}); code != http.StatusLocked {
		t.Fatalf("recovery must lock after five failures: %d %v", code, res)
	}
	// …and passing recovery is what lifts an MPIN lockout.
	locked, _ := e.finished()
	for i := 0; i < 5; i++ {
		e.verify(locked, "000001")
	}
	if code, _ := e.verify(locked, authTestPin); code != http.StatusLocked {
		t.Fatalf("set-up: account should be MPIN-locked, got %d", code)
	}
	code, res = onbPost(t, e.mux, "/auth/security-questions/verify", map[string]any{"userId": locked, "answers": authTestAnswers})
	if code != 200 {
		t.Fatalf("recovery on an MPIN-locked account: %d %v", code, res)
	}
	if code, res := e.verify(locked, authTestPin); code != 200 {
		t.Fatalf("passing recovery must lift the MPIN lockout: %d %v", code, res)
	}

	// Which questions a person chose: canonical id only.
	req := httptest.NewRequest("GET", "/auth/security-questions/"+id, nil)
	rec := httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	var got struct{ Questions []string }
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if rec.Code != 200 || len(got.Questions) != 5 {
		t.Fatalf("questions list: %d %s", rec.Code, rec.Body.String())
	}
	req = httptest.NewRequest("GET", "/auth/security-questions/not-a-uuid", nil)
	rec = httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Fatalf("a malformed id must be 400, not a database error: %d", rec.Code)
	}
}

// ── Sign-up details the gate depends on ────────────────────────────────

func TestAuthSignupDetails(t *testing.T) {
	e := authTestSetup(t)

	// Lookup of an unfinished sign-up says so but does not hand out its id.
	id, ticket, body := e.start()
	code, res := onbPost(t, e.mux, "/auth/lookup", body)
	if code != 200 || res["exists"] != true || res["onboardingComplete"] != false {
		t.Fatalf("lookup, unfinished: %d %v", code, res)
	}
	if _, has := res["userId"]; has {
		t.Fatalf("lookup must not reveal the id of an unfinished sign-up: %v", res)
	}

	// A second attempt with different questions replaces the first set.
	save := func(answers []map[string]any) {
		t.Helper()
		if code, res := onbPost(t, e.mux, "/auth/security-questions/save", map[string]any{"userId": id, "answers": answers, "onboardTicket": ticket}); code != 200 {
			t.Fatalf("save: %d %v", code, res)
		}
	}
	save(authTestAnswers)
	second := []map[string]any{
		{"questionCode": "first_pet", "answer": "tom"},
		{"questionCode": "favourite_book", "answer": "dune"},
		{"questionCode": "first_job_city", "answer": "goa"},
		{"questionCode": "oldest_cousin", "answer": "anil"},
		{"questionCode": "street_grew_up", "answer": "mg road"},
	}
	save(second)
	var n int
	if err := db.Pool.QueryRow(e.ctx, `SELECT COUNT(*) FROM user_security_questions WHERE user_id = $1`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 5 {
		t.Fatalf("after two saves the account must have 5 answers, has %d", n)
	}
	// Only the second set recovers the account.
	if code, _ := onbPost(t, e.mux, "/auth/security-questions/verify", map[string]any{"userId": id, "answers": authTestAnswers}); code != 401 {
		t.Fatalf("the replaced answers must no longer pass, got %d", code)
	}
	code, res = onbPost(t, e.mux, "/auth/security-questions/verify", map[string]any{"userId": id, "answers": second})
	rt, _ := res["recoveryTicket"].(string)
	if code != 200 || rt == "" {
		t.Fatalf("the saved answers must pass: %d %v", code, res)
	}

	// Recovery on a sign-up that stopped before the MPIN finishes the account:
	// the sign-up routes are then closed on it, ticket or not.
	if code, res := onbPost(t, e.mux, "/auth/mpin/recover", map[string]any{"userId": id, "recoveryTicket": rt, "mpin": "739164"}); code != 200 {
		t.Fatalf("recover on an unfinished sign-up: %d %v", code, res)
	}
	if code, res := onbPost(t, e.mux, "/auth/mpin/set", map[string]any{"userId": id, "mpin": authTestPin, "onboardTicket": ticket}); code != 403 {
		t.Fatalf("mpin/set after recovery finished the account must be 403: %d %v", code, res)
	}
	if code, res := onbPost(t, e.mux, "/auth/security-questions/save", map[string]any{"userId": id, "answers": authTestAnswers, "onboardTicket": ticket}); code != 403 {
		t.Fatalf("questions/save after recovery finished the account must be 403: %d %v", code, res)
	}
	if code, _ := e.verify(id, "739164"); code != 200 {
		t.Fatalf("the recovered MPIN must sign in, got %d", code)
	}

	// The upper-case spelling of an id is the same account to the gate.
	up, upTicket, _ := e.start()
	if code, res := onbPost(t, e.mux, "/auth/mpin/set", map[string]any{"userId": strings.ToUpper(up), "mpin": authTestPin, "onboardTicket": upTicket}); code != 200 {
		t.Fatalf("mpin/set with the id in upper case: %d %v", code, res)
	}
}

// ── The sign-up email code gets five tries ─────────────────────────────

func TestAuthOnboardOtpAttempts(t *testing.T) {
	e := authTestSetup(t)
	email := fmt.Sprintf("otp_%d@example.com", e.stamp)
	t.Cleanup(func() { _, _ = db.Pool.Exec(e.ctx, `DELETE FROM otp_codes WHERE email = $1`, email) })
	issue := func(code string) {
		t.Helper()
		h, err := authHashOTP(code)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Pool.Exec(e.ctx, `UPDATE otp_codes SET consumed_at = NOW() WHERE email = $1 AND consumed_at IS NULL`, email); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Pool.Exec(e.ctx,
			`INSERT INTO otp_codes (email, code_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`, email, h); err != nil {
			t.Fatal(err)
		}
	}
	try := func(code string) (int, map[string]any) {
		return onbPost(t, e.mux, "/auth/onboard/verify-otp", map[string]any{"email": email, "code": code})
	}

	issue("314159")
	for i := 0; i < 5; i++ {
		if code, res := try("000000"); code != 401 || onbErrCode(res) != "invalid_code" {
			t.Fatalf("wrong code %d: %d %v", i+1, code, res)
		}
	}
	if code, res := try("314159"); code != 429 || onbErrCode(res) != "too_many_attempts" {
		t.Fatalf("the sixth try must be refused even when right: %d %v", code, res)
	}
	if code, _ := try("314159"); code != 401 {
		t.Fatalf("a code that ran out of tries is dead, got %d", code)
	}

	// A fresh code: four wrong, then right on the fifth and last try.
	issue("271828")
	for i := 0; i < 4; i++ {
		try("000000")
	}
	code, res := try("271828")
	if code != 200 || res["emailTicket"] == nil {
		t.Fatalf("right code on the fifth try: %d %v", code, res)
	}
	if code, _ := try("271828"); code != 401 {
		t.Fatalf("a used code must not work twice, got %d", code)
	}
	// No code outstanding at all.
	if code, _ := onbPost(t, e.mux, "/auth/onboard/verify-otp", map[string]any{"email": "nobody_" + email, "code": "123456"}); code != 401 {
		t.Fatalf("no code issued: got %d", code)
	}
}

// ── The older routes cannot open an email + MPIN account ───────────────

func TestAuthLegacyRoutes(t *testing.T) {
	e := authTestSetup(t)
	id, body := e.finished()
	phone, _ := body["phone"].(string)

	smsCode := func(phone, code string) string {
		t.Helper()
		ph, err := authHashPhone(authNormalizePhone(phone))
		if err != nil {
			t.Fatal(err)
		}
		h, err := authHashOTP(code)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Pool.Exec(e.ctx,
			`INSERT INTO otp_codes (phone_hash, code_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`, ph, h); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = db.Pool.Exec(e.ctx, `DELETE FROM otp_codes WHERE phone_hash = $1`, ph) })
		return ph
	}

	// A text-message code for the account's number is not a way round its MPIN.
	smsCode(phone, "555123")
	code, res := onbPost(t, e.mux, "/auth/verify-otp-phone", map[string]any{"phone": phone, "otp": "555123"})
	if code != 403 || res["accessToken"] != nil {
		t.Fatalf("phone OTP must not sign in to an email + MPIN account: %d %v", code, res)
	}
	var sessions int
	if err := db.Pool.QueryRow(e.ctx, `SELECT COUNT(*) FROM refresh_tokens WHERE user_id = $1`, id).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if sessions != 0 {
		t.Fatalf("no session may have been issued, found %d", sessions)
	}
	// …nor to one whose sign-up is still in progress.
	_, _, pending := e.start()
	pendingPhone, _ := pending["phone"].(string)
	smsCode(pendingPhone, "555124")
	if code, res := onbPost(t, e.mux, "/auth/verify-otp-phone", map[string]any{"phone": pendingPhone, "otp": "555124"}); code != 403 {
		t.Fatalf("phone OTP on an unfinished email + MPIN sign-up: %d %v", code, res)
	}

	// A number with no such account still signs up the old way.
	fresh := fmt.Sprintf("+9196%08d", (e.stamp/1000)%100000000)
	ph := smsCode(fresh, "555125")
	t.Cleanup(func() {
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM users WHERE phone_hash = $1 AND email_lookup IS NULL)`, ph)
		_, _ = db.Pool.Exec(e.ctx, `DELETE FROM users WHERE phone_hash = $1 AND email_lookup IS NULL`, ph)
	})
	if code, res := onbPost(t, e.mux, "/auth/verify-otp-phone", map[string]any{"phone": fresh, "otp": "555125"}); code != 200 || res["accessToken"] == nil {
		t.Fatalf("phone sign-up for a number with no account: %d %v", code, res)
	}

	// Google sign-in with no client id configured cannot check who the token was
	// issued to, so it refuses (before any call to Google).
	t.Setenv("GOOGLE_WEB_CLIENT_ID", "")
	if code, _ := onbPost(t, e.mux, "/auth/google", map[string]any{"idToken": "x.y.z"}); code != 500 {
		t.Fatalf("/auth/google without GOOGLE_WEB_CLIENT_ID must refuse, got %d", code)
	}
}

// ── No database needed ─────────────────────────────────────────────────

func TestAuthClientIP(t *testing.T) {
	req := func(remote string, h map[string]string) *http.Request {
		r := httptest.NewRequest("POST", "/auth/lookup", nil)
		r.RemoteAddr = remote
		for k, v := range h {
			r.Header.Set(k, v)
		}
		return r
	}
	for _, c := range []struct {
		name   string
		remote string
		h      map[string]string
		want   string
	}{
		{"direct client, headers are the client's own word", "203.0.113.9:4000", map[string]string{"CF-Connecting-IP": "198.51.100.1", "X-Real-IP": "198.51.100.2", "X-Forwarded-For": "198.51.100.3"}, "203.0.113.9"},
		{"behind Cloudflare and nginx", "127.0.0.1:5000", map[string]string{"CF-Connecting-IP": "198.51.100.1", "X-Real-IP": "172.70.1.1", "X-Forwarded-For": "198.51.100.1, 172.70.1.1"}, "198.51.100.1"},
		{"behind nginx only (docker bridge)", "172.18.0.1:5000", map[string]string{"X-Real-IP": "198.51.100.2", "X-Forwarded-For": "6.6.6.6, 198.51.100.2"}, "198.51.100.2"},
		{"forwarded-for only: the last hop, not the client's claim", "10.0.0.5:5000", map[string]string{"X-Forwarded-For": "6.6.6.6, 198.51.100.7"}, "198.51.100.7"},
		{"proxy sent nothing usable", "127.0.0.1:5000", map[string]string{"CF-Connecting-IP": "not-an-ip", "X-Forwarded-For": "also bad"}, "127.0.0.1"},
		{"ipv6 through the proxy", "[::1]:5000", map[string]string{"CF-Connecting-IP": "2001:db8::1"}, "2001:db8::1"},
		{"no port", "203.0.113.9", nil, "203.0.113.9"},
	} {
		if got := authClientIP(req(c.remote, c.h)); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestAuthUserID(t *testing.T) {
	const id = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"
	for in, want := range map[string]string{
		id:                              id,
		strings.ToUpper(id):             id,
		"  " + id + "\n":                id,
		"{" + id + "}":                  "",
		strings.ReplaceAll(id, "-", ""): "",
		"a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11": "",
		id + "'": "",
		"":       "",
		"42":     "",
	} {
		if got := authUserID(in); got != want {
			t.Errorf("authUserID(%q) = %q, want %q", in, got, want)
		}
	}
	if got := authUserID(float64(7)); got != "" {
		t.Errorf("a number is not a user id, got %q", got)
	}
	if got := authUserID(nil); got != "" {
		t.Errorf("nil is not a user id, got %q", got)
	}
}
