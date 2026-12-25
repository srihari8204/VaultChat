package routes

// What happens to stock and money after an order was accepted: items that drop
// out or are weighed, returns, and khata rows for strangers and walk-ins.
//
//	SHOP_TEST_DB=1 JWT_SECRET=test DB_HOST=… DB_PORT=… DB_USER=… DB_NAME=… \
//	go test ./internal/routes -run TestShopAfterAccept

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"testing"

	"vaultchat/backend-go/internal/db"
)

func TestShopAfterAccept(t *testing.T) {
	if os.Getenv("SHOP_TEST_DB") != "1" {
		t.Skip("set SHOP_TEST_DB=1, JWT_SECRET and DB_* to run against a scratch database")
	}
	ctx := context.Background()
	if err := db.Connect(ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	mux := http.NewServeMux()
	RegisterShopBook(mux)
	RegisterShopBookBilling(mux)
	RegisterShopBookPayments(mux)
	RegisterShopBookReturns(mux)

	row := func(q string, args []any, dest ...any) {
		t.Helper()
		if err := db.Pool.QueryRow(ctx, q, args...).Scan(dest...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	newUser := func(email string) (id string) {
		t.Helper()
		row(`INSERT INTO users (email, name) VALUES ($1, 'Test') RETURNING id`, []any{email}, &id)
		t.Cleanup(func() { _, _ = db.Pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, id) })
		return id
	}
	want := func(what string, got, exp any) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(exp) {
			t.Errorf("%s: got %v, want %v", what, got, exp)
		}
	}
	post := func(uid, path, body string) (int, map[string]any) {
		t.Helper()
		return call(t, mux, uid, "POST", path, body)
	}

	owner, cust, stranger := newUser("owner@accept.test"), newUser("customer@accept.test"), newUser("stranger@accept.test")
	var shop, rice, dal string
	row(`INSERT INTO shopbook_shop (owner_user_id, name, approved) VALUES ($1,'S',TRUE) RETURNING id`, []any{owner}, &shop)
	row(`INSERT INTO shopbook_product (shop_id, name, price, tax_percent, track_stock) VALUES ($1,'Rice',100,18,TRUE) RETURNING id`, []any{shop}, &rice)
	row(`INSERT INTO shopbook_product (shop_id, name, price, track_stock) VALUES ($1,'Dal',200,TRUE) RETURNING id`, []any{shop}, &dal)
	exec(`INSERT INTO shopbook_stock (product_id, shop_id, on_hand) VALUES ($1,$3,10), ($2,$3,10)`, rice, dal, shop)
	exec(`INSERT INTO shopbook_coupon (shop_id, code, kind, value) VALUES ($1,'HALF','percent',50)`, shop)
	stock := func(id string) string {
		t.Helper()
		var onHand, reserved float64
		row(`SELECT on_hand, reserved FROM shopbook_stock WHERE product_id=$1`, []any{id}, &onHand, &reserved)
		return fmt.Sprintf("%g/%g", onHand, reserved)
	}
	accepted := func(extra string) (string, map[string]string) {
		t.Helper()
		_, out := post(cust, "/shopbook/orders", `{"shopId":"`+shop+`"`+extra+`,"items":[{"productId":"`+rice+`","name":"Rice","qty":3},{"productId":"`+dal+`","name":"Dal","qty":2}]}`)
		id, _ := out["id"].(string)
		items := map[string]string{}
		for _, n := range []string{"Rice", "Dal"} {
			var item string
			row(`SELECT id FROM shopbook_order_item WHERE order_id=$1 AND name=$2`, []any{id, n}, &item)
			items[n] = item
			post(owner, "/shopbook/my-shop/orders/"+id+"/item/"+item, `{"availability":"available"}`)
		}
		code, _ := post(owner, "/shopbook/my-shop/orders/"+id+"/status", `{"status":"accepted"}`)
		want("accept", code, 200)
		return id, items
	}

	// ── an item that drops out after acceptance is not held for ever ──
	id, items := accepted(`,"idempotencyKey":"a1"`)
	want("held", stock(rice)+" "+stock(dal), "10/3 10/2")
	post(owner, "/shopbook/my-shop/orders/"+id+"/item/"+items["Dal"], `{"availability":"unavailable"}`)
	code, _ := post(owner, "/shopbook/my-shop/orders/"+id+"/status", `{"status":"cancelled","reason":"x"}`)
	want("cancel", code, 200)
	want("everything is back", stock(rice)+" "+stock(dal), "10/0 10/0")

	// ── weighed, removed and added at the counter; coupon switched off since ──
	id, items = accepted(`,"idempotencyKey":"a2","couponCode":"HALF"`)
	exec(`UPDATE shopbook_coupon SET active=FALSE WHERE shop_id=$1`, shop)
	for _, st := range []string{"preparing", "packing"} {
		post(owner, "/shopbook/my-shop/orders/"+id+"/status", `{"status":"`+st+`"}`)
	}
	code, bill := post(owner, "/shopbook/my-shop/orders/"+id+"/bill",
		`{"lines":[{"id":"`+items["Rice"]+`","fulfilledQty":2.5},{"id":"`+items["Dal"]+`","removed":true}],
		  "add":{"productId":"`+rice+`","name":"Rice","qty":1}}`)
	want("bill keeps the coupon", fmt.Sprint(code, bill["total"]), "200 175") // 3.5 × 100, half off
	post(owner, "/shopbook/my-shop/orders/"+id+"/status", `{"status":"ready"}`)
	code, out := post(cust, "/shopbook/orders/"+id+"/collected", "")
	want("collected", fmt.Sprint(code, out["error"]), "200 <nil>")
	want("the shelf lost what was packed", stock(rice)+" "+stock(dal), "6.5/0 10/0")

	// ── a return pays back what was paid, once ──
	ret := func(qty string) (int, any) {
		t.Helper()
		code, out := post(cust, "/shopbook/orders/"+id+"/return", `{"reason":"bad","items":[{"orderItemId":"`+items["Rice"]+`","qty":`+qty+`}]}`)
		if rid, _ := out["id"].(string); rid != "" {
			exec(`UPDATE shopbook_return SET status='completed' WHERE id=$1`, rid)
		}
		return code, out["refundTotal"]
	}
	code, back := ret("1.5")
	want("refund is the discounted price without tax", fmt.Sprint(code, back), "201 75")
	code, _ = ret("1.5")
	want("the same goods cannot come back twice", code, 400)
	// 1 of the 2.5 is left; two requests sent together must not both get it
	codes := make(chan int, 2)
	for range 2 {
		go func() {
			code, _ := call(t, mux, cust, "POST", "/shopbook/orders/"+id+"/return",
				`{"reason":"bad","items":[{"orderItemId":"`+items["Rice"]+`","qty":1}]}`)
			codes <- code
		}()
	}
	first, second := <-codes, <-codes
	want("the rest can, once", fmt.Sprint(min(first, second), max(first, second)), "201 409") // idx_shopbook_return_one_open
	var refunded float64
	row(`SELECT SUM(refund_total) FROM shopbook_return WHERE order_id=$1`, []any{id}, &refunded)
	want("refunded in all", refunded, 125) // 2.5 × 100, half off

	// ── weighed heavier than the count allows, with another order waiting ──
	heavy, items := accepted(`,"idempotencyKey":"a3"`)
	other, _ := accepted(`,"idempotencyKey":"a4"`)
	exec(`UPDATE shopbook_stock SET on_hand=4 WHERE product_id=$1`, dal) // 2 for each order, none spare
	for _, st := range []string{"preparing", "packing"} {
		post(owner, "/shopbook/my-shop/orders/"+heavy+"/status", `{"status":"`+st+`"}`)
	}
	code, bill = post(owner, "/shopbook/my-shop/orders/"+heavy+"/bill", `{"lines":[{"id":"`+items["Dal"]+`","fulfilledQty":2.18}]}`)
	want("billed as weighed", fmt.Sprint(code, bill["total"]), "200 736") // 3 × 100 + 2.18 × 200
	post(owner, "/shopbook/my-shop/orders/"+heavy+"/status", `{"status":"ready"}`)
	code, out = post(cust, "/shopbook/orders/"+heavy+"/collected", "")
	want("collected all the same", fmt.Sprint(code, out["error"]), "200 <nil>")
	want("the other order keeps its share", stock(dal), "2/2")
	var why string
	row(`SELECT reason FROM shopbook_stock_movement WHERE ref_id=$1 AND product_id=$2 AND kind='sale'`, []any{heavy, dal}, &why)
	want("and the owner can see why", why, "order collected; 0.18 more than the stock count")
	post(owner, "/shopbook/my-shop/orders/"+other+"/status", `{"status":"cancelled","reason":"x"}`)

	// ── a stranger cannot be turned into a customer ──
	code, _ = post(owner, "/shopbook/my-shop/customers/"+stranger+"/credit-limit", `{"creditLimit":500}`)
	want("credit limit for a stranger", code, 403)
	code, _ = post(owner, "/shopbook/my-shop/payments", `{"customerId":"`+stranger+`","amount":5}`)
	want("payment for a stranger", code, 403)
	code, _ = post(owner, "/shopbook/my-shop/customers/"+cust+"/credit-limit", `{"creditLimit":500}`)
	want("credit limit for a customer", code, 200)

	// ── a walk-in who owes money must not stop everybody else's reminder ──
	exec(`INSERT INTO shopbook_khata_customer (shop_id, name) VALUES ($1,'Ramesh')`, shop)
	exec(`INSERT INTO shopbook_ledger (shop_id, khata_customer_id, type, amount)
	      SELECT $1, id, 'purchase', 400 FROM shopbook_khata_customer WHERE shop_id=$1`, shop)
	sbSendWeeklyReminders(ctx)
	var n int
	row(`SELECT COUNT(*) FROM shopbook_notification WHERE user_id=$1 AND event='reminder'`, []any{cust}, &n)
	want("reminder", n, 1)
}
