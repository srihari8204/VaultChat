package routes

import (
	"context"
	"net/http"
	"os"
	"testing"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/vault"
)

// Saving the profile must change what everyone reads (the *_cipher columns), and
// must never move the account to a phone number nobody has proved is theirs.
// Same setup as TestShopOrders.
func TestProfilePut(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	enc := func(v string) string {
		t.Helper()
		c, err := vault.Encrypt(v)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	var user string
	if err := db.Pool.QueryRow(ctx, `
		INSERT INTO users (email, first_name_cipher, last_name_cipher, status_cipher, phone_hash)
		VALUES ('profile@put.test', $1, $2, $3, 'own-number') RETURNING id`,
		enc("Old"), enc("Name"), enc("old about")).Scan(&user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, user) })
	mux := http.NewServeMux()
	RegisterUser(mux)

	if code, out := call(t, mux, user, "PUT", "/user/profile",
		`{"name":"Asha Rao Devi","status":"new about","phone":"9876543210"}`); code != 200 {
		t.Fatalf("save: got %d %v", code, out)
	}
	_, out := call(t, mux, user, "GET", "/user/profile", "")
	if out["name"] != "Asha Rao Devi" || out["status"] != "new about" {
		t.Errorf("read back name %v, status %v", out["name"], out["status"])
	}
	var phone, hash *string
	if err := db.Pool.QueryRow(ctx, `SELECT phone, phone_hash FROM users WHERE id=$1`, user).Scan(&phone, &hash); err != nil {
		t.Fatal(err)
	}
	if phone != nil || hash == nil || *hash != "own-number" {
		t.Errorf("an unproved phone number was stored")
	}

	if code, _ := call(t, mux, user, "PUT", "/user/profile", `{"status":""}`); code != 200 {
		t.Errorf("clear about: got %d", code)
	}
	_, out = call(t, mux, user, "GET", "/user/profile", "")
	if s, _ := out["status"].(string); s != "" || out["name"] != "Asha Rao Devi" {
		t.Errorf("after clearing the about: name %v, status %v", out["name"], out["status"])
	}
}
