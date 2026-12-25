package routes

import (
	"context"
	"net/http"
	"os"
	"testing"

	"vaultchat/backend-go/internal/db"
)

// A phone whose last user signed out offline, and whose next user signs in: the
// first one's calls and messages must stop arriving there. Same setup as
// TestShopOrders.
func TestPushTokenFollowsTheSignedInAccount(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	mux := http.NewServeMux()
	RegisterUser(mux)
	RegisterCalls(mux)
	var ids [2]string
	for i, email := range []string{"first@push.test", "second@push.test"} {
		if err := db.Pool.QueryRow(ctx, `INSERT INTO users (email) VALUES ($1) RETURNING id`, email).Scan(&ids[i]); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, ids[i]) })
	}
	register := func(uid, phone string) {
		t.Helper()
		for path, body := range map[string]string{
			"/user/devices": `{"pushToken":"ExponentPushToken[` + phone + `]","platform":"android"}`,
			"/call/token":   `{"fcmToken":"fcm-token-of-` + phone + `","platform":"android"}`,
		} {
			if code, out := call(t, mux, uid, "POST", path, body); code != 200 {
				t.Fatalf("%s: got %d %v", path, code, out)
			}
		}
	}
	count := func(uid string) (n int) {
		t.Helper()
		if err := db.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM devices WHERE user_id=$1`, uid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	register(ids[0], "shared")
	register(ids[0], "own")
	if n := count(ids[0]); n != 4 {
		t.Fatalf("first user, two phones: %d rows, want 4", n)
	}
	register(ids[1], "shared")
	register(ids[1], "shared") // every app start registers again
	if a, b := count(ids[0]), count(ids[1]); a != 2 || b != 2 {
		t.Errorf("after the hand-over: first %d, second %d; want 2 (the other phone) and 2", a, b)
	}
}
