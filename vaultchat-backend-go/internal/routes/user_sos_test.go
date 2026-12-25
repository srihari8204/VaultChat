package routes

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/redisx"
)

// The sender was told every trusted contact had been alerted, including those
// with no device to alert. Same setup as TestCallSession; Expo is a stub.
func TestSosCountsOnlyPeopleReached(t *testing.T) {
	if os.Getenv("CALL_TEST_DB") != "1" {
		t.Skip("set CALL_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	var sent []map[string]any
	down := false
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down {
			w.WriteHeader(400)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		sent = nil
		_ = json.Unmarshal(raw, &sent)
		out := []map[string]any{}
		for _, m := range sent {
			if strings.Contains(m["to"].(string), "gone") {
				out = append(out, map[string]any{"status": "error", "details": map[string]any{"error": "DeviceNotRegistered"}})
			} else {
				out = append(out, map[string]any{"status": "ok"})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": out})
	}))
	old := userExpoPushURL
	userExpoPushURL = stub.URL
	t.Cleanup(func() { userExpoPushURL = old; stub.Close() })

	ids := map[string]string{}
	for _, n := range []string{"me", "two", "none", "gone"} {
		var id string
		if err := db.Pool.QueryRow(ctx, `INSERT INTO users (email, name) VALUES ($1,$2) RETURNING id`, n+"@sos.test", n).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[n] = id
	}
	t.Cleanup(func() {
		for _, id := range ids {
			_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, id)
		}
	})
	for _, n := range []string{"two", "none", "gone"} {
		if _, err := db.Pool.Exec(ctx, `INSERT INTO trusted_contacts (owner_id, contact_id) VALUES ($1,$2)`, ids["me"], ids[n]); err != nil {
			t.Fatal(err)
		}
	}
	// "two" has two phones, "none" only a call token, "gone" a dead install.
	for tok, n := range map[string]string{
		"ExponentPushToken[a]": "two", "ExponentPushToken[b]": "two", "fcm:x": "none", "ExponentPushToken[gone]": "gone",
	} {
		if _, err := db.Pool.Exec(ctx, `INSERT INTO devices (user_id, push_token, platform) VALUES ($1,$2,'android')`, ids[n], tok); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	RegisterFamilySafety(mux)
	send := func(body string) map[string]any {
		t.Helper()
		code, out := call(t, mux, ids["me"], "POST", "/user/sos", body)
		if code != 200 {
			t.Fatalf("got %d %v", code, out)
		}
		return out
	}

	out := send(`{"latitude":17.5,"longitude":78.25,"locationAgeSec":245}`)
	if out["contactsNotified"] != 1.0 || out["contactsTotal"] != 3.0 {
		t.Errorf("notified %v of %v, want 1 of 3", out["contactsNotified"], out["contactsTotal"])
	}
	if len(sent) == 0 {
		t.Fatal("nothing was sent")
	}
	if b, _ := sent[0]["body"].(string); !strings.Contains(b, "q=17.5,78.25") || !strings.Contains(b, "4 min ago") {
		t.Errorf("push text: %q", b)
	}
	if sent[0]["channelId"] != "sos" {
		t.Errorf("channel: %v", sent[0]["channelId"])
	}
	// What released apps send, and read back, is unchanged.
	if out["id"] == nil || out["createdAt"] == nil {
		t.Errorf("response: %v", out)
	}
	// A fresh position is not labelled with an age.
	send(`{"latitude":1,"longitude":2,"locationAgeSec":3}`)
	if b, _ := sent[0]["body"].(string); strings.Contains(b, "ago") {
		t.Errorf("push text: %q", b)
	}
	// The push service refuses everything: nobody was alerted.
	down = true
	if out := send(`{}`); out["contactsNotified"] != 0.0 {
		t.Errorf("push service down: notified %v, want 0", out["contactsNotified"])
	}
	down = false

	// The sender's phone loses its connection straight after pressing SOS: the
	// alert still goes out.
	gone, cancel := context.WithCancel(ctx)
	cancel()
	sent = nil
	req := httptest.NewRequest("POST", "/user/sos", strings.NewReader(`{}`)).WithContext(gone)
	req.Header.Set("Authorization", "Bearer "+tokenFor(t, ids["me"]))
	mux.ServeHTTP(httptest.NewRecorder(), req)
	if len(sent) == 0 {
		t.Error("an SOS was dropped because the sender's connection was")
	}

	// One phone, two accounts: one push, and one person reached.
	if _, err := db.Pool.Exec(ctx, `INSERT INTO devices (user_id, push_token, platform) VALUES ($1,'ExponentPushToken[a]','android')`, ids["none"]); err != nil {
		t.Fatal(err)
	}
	out = send(`{"contactIds":["` + ids["none"] + `","` + ids["two"] + `"]}`)
	if len(sent) != 2 || out["contactsTotal"] != 2.0 {
		t.Errorf("shared phone: %d pushes, %v", len(sent), out)
	}
}

// The PIN check accepts the account's MPIN, and a sync code hands over a name,
// an email and a phone number. Neither may be guessed without limit.
func TestGuessLimits(t *testing.T) {
	if os.Getenv("CALL_TEST_DB") != "1" {
		t.Skip("set CALL_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	redisx.Connect()
	var me, chat string
	if err := db.Pool.QueryRow(ctx, `INSERT INTO users (email, name) VALUES ('guess@sos.test','g') RETURNING id`).Scan(&me); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, me) })
	mux := http.NewServeMux()
	RegisterUser(mux)
	RegisterContacts(mux)

	if code, _ := call(t, mux, me, "POST", "/user/pin", `{"pin":"482913"}`); code != 200 {
		t.Fatalf("set pin: %d", code)
	}
	// Four wrong, then the right one: allowed, and it clears the count.
	for round := 0; round < 2; round++ {
		for i := 0; i < 4; i++ {
			if code, out := call(t, mux, me, "POST", "/user/pin/verify", `{"pin":"000000"}`); code != 200 || out["ok"] != false {
				t.Fatalf("wrong pin %d/%d: %d %v", round, i, code, out)
			}
		}
		if code, out := call(t, mux, me, "POST", "/user/pin/verify", `{"pin":"482913"}`); code != 200 || out["ok"] != true {
			t.Fatalf("right pin: %d %v", code, out)
		}
	}
	for i := 0; i < 5; i++ {
		call(t, mux, me, "POST", "/user/pin/verify", `{"pin":"000000"}`)
	}
	if code, out := call(t, mux, me, "POST", "/user/pin/verify", `{"pin":"482913"}`); code != 429 || out["retryAfter"] == nil {
		t.Errorf("after 5 wrong: %d %v, want 429", code, out)
	}

	for i := 0; i < 10; i++ {
		if code, _ := call(t, mux, me, "POST", "/contacts/sync/verify", `{"code":"000000"}`); code == 429 {
			t.Fatalf("sync code: limited after %d", i)
		}
	}
	if code, _ := call(t, mux, me, "POST", "/contacts/sync/verify", `{"code":"000000"}`); code != 429 {
		t.Errorf("sync code guess 11: %d, want 429", code)
	}

	// Same handler file: a scheduled message that carries meta was refused
	// ("cannot find encode plan"), so no reply or media could be scheduled.
	if err := db.Pool.QueryRow(ctx, `INSERT INTO chats (type, created_by) VALUES ('group',$1) RETURNING id`, me).Scan(&chat); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM chats WHERE id=$1`, chat) })
	if _, err := db.Pool.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role) VALUES ($1,$2,'admin')`, chat, me); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	code, out := call(t, mux, me, "POST", "/user/scheduled-messages",
		`{"chatId":"`+chat+`","sendAt":"`+at+`","type":"text","content":"x","meta":{"a":1}}`)
	if m, _ := out["meta"].(map[string]any); code != 200 || m["a"] != 1.0 {
		t.Errorf("scheduled message with meta: %d %v", code, out)
	}
}
