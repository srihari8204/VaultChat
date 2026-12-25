package routes

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"vaultchat/backend-go/internal/db"
	"vaultchat/backend-go/internal/redisx"
)

// /user/pin/verify answered any number of guesses, and it accepts the MPIN too.
// Same setup as TestShopOrders.
func TestPinVerifyLimit(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	hash, _ := bcrypt.GenerateFromPassword([]byte("4821"), bcrypt.MinCost)
	var user string
	if err := db.Pool.QueryRow(ctx,
		`INSERT INTO users (email, name, pin_hash) VALUES ('pin@routes.test','P',$1) RETURNING id`, string(hash)).Scan(&user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, user) })
	mux := http.NewServeMux()
	RegisterUser(mux)
	try := func(pin string) (int, any) {
		code, out := call(t, mux, user, "POST", "/user/pin/verify", `{"pin":"`+pin+`"}`)
		return code, out["ok"]
	}

	// Four misses and the right PIN: the count starts again.
	for i := 0; i < 4; i++ {
		if code, ok := try(fmt.Sprintf("000%d", i)); code != 200 || ok != false {
			t.Fatalf("miss %d: got %d %v", i, code, ok)
		}
	}
	if code, ok := try("4821"); code != 200 || ok != true {
		t.Fatalf("right PIN after four misses: got %d %v", code, ok)
	}
	for i := 0; i < 5; i++ {
		if code, _ := try(fmt.Sprintf("111%d", i)); code != 200 {
			t.Fatalf("miss %d after a success: got %d", i, code)
		}
	}
	// Locked now, for the right PIN as well.
	if code, ok := try("4821"); code != 429 || ok == true {
		t.Errorf("after five misses: got %d %v, want 429", code, ok)
	}
	// Signing in with the MPIN is a separate count and is not affected.
	if _, locked, _, err := authBeginGuess(ctx, user, "", "mpin"); err != nil || locked {
		t.Errorf("mpin sign-in locked=%v err=%v", locked, err)
	}
}

func TestSyncCodeGuesses(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" || os.Getenv("REDIS_PORT") == "" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET, DB_* and REDIS_* to run against scratch services")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	redisx.Connect()
	t.Cleanup(func() { redisx.Client = nil })
	ids := map[string]string{}
	for _, n := range []string{"a", "b", "c"} {
		var id string
		if err := db.Pool.QueryRow(ctx, `INSERT INTO users (email, name) VALUES ($1,$2) RETURNING id`, n+"@sync.test", n).Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[n] = id
	}
	t.Cleanup(func() {
		for _, id := range ids {
			_, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, id)
		}
	})
	mux := http.NewServeMux()
	RegisterContacts(mux)
	verify := func(who, code string) int {
		st, _ := call(t, mux, ids[who], "POST", "/contacts/sync/verify", `{"code":"`+code+`"}`)
		return st
	}
	_, out := call(t, mux, ids["a"], "POST", "/contacts/sync/create", "")
	code, _ := out["code"].(string)
	if st := verify("b", code); st != 200 {
		t.Fatalf("right code: got %d", st)
	}
	if st := verify("c", code); st != 409 {
		t.Errorf("used code: got %d, want 409", st)
	}
	miss := "000000"
	if code == miss {
		miss = "000001"
	}
	for i := 0; i < 9; i++ {
		if st := verify("c", miss); st != 404 {
			t.Fatalf("miss %d: got %d", i, st)
		}
	}
	if st := verify("c", miss); st != 429 {
		t.Errorf("eleventh try: got %d, want 429", st)
	}
}
