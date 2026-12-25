package routes

// Who may finish a sign-up. /auth/mpin/set and /auth/security-questions/save
// take a bare userId (the caller has no token yet); they once accepted ANY
// userId, so knowing a user's id was enough to replace their MPIN and recovery
// answers and sign in as them. This pins the gate that replaced that.
//
// Runs against a scratch database with the migrations applied:
//
//	AUTH_TEST_DB=1 DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	VAULTCHAT_LOOKUP_PEPPER=… VAULTCHAT_MASTER_KEY=<64 hex> go test ./internal/routes -run TestOnboardGate

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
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
