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

	"vaultchat/backend-go/internal/db"
)

// The sender was told every trusted contact had been alerted, including those
// with no device to alert. Same setup as TestShopOrders; Expo is a stub.
func TestSosCountsOnlyPeopleReached(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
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
	RegisterUser(mux)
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
}
