package ingest

import (
	"context"
	"github.com/google/uuid"
	"testing"
)

// A phone can be offline during logout and deliver an old request after a new account registers.
func TestDeviceReassignmentSurvivesLateLogoutAndTokenRetry(t *testing.T) {
	f := newReceiptFixture(t)
	ctx := context.Background()
	device := DeviceInfo{DeviceID: uuid.NewString(), Platform: "ios", AppVersion: "2.10", OSVersion: "18"}
	a, b := "synthetic-customer", "next-customer"
	anonA, anonB := uuid.NewString(), uuid.NewString()
	register := func(owner, anon string, epoch int) {
		t.Helper()
		msg := IngestBatchPayload{Endpoint: "devices_token", Device: &device, Token: &TokenPayload{
			PushToken: "fixture-token", ExternalID: &owner, AnonID: &anon, Epoch: epoch, OSPermission: "granted"}}
		if err := f.c.handle(ctx, f.tenantID, f.appID, &msg, newCHRows()); err != nil {
			t.Fatal(err)
		}
	}
	logout := func(owner, anon string, epoch int) {
		t.Helper()
		msg := IngestBatchPayload{Endpoint: "devices_logout", Logout: &LogoutPayload{DeviceID: device.DeviceID, ExternalID: &owner, AnonID: &anon, Epoch: epoch}}
		if err := f.c.handle(ctx, f.tenantID, f.appID, &msg, newCHRows()); err != nil {
			t.Fatal(err)
		}
	}
	register(a, anonA, 1)
	logout(a, anonA, 1)
	register(b, anonB, 2)
	logout(a, anonA, 1)
	register(a, anonA, 1)
	var owner string
	err := f.c.pg.QueryRow(ctx, `SELECT u.external_id FROM devices d JOIN users u ON u.id=d.user_id
        WHERE d.tenant_id=$1 AND d.app_id=$2 AND d.id=$3 AND d.token_status='active' AND d.push_token='fixture-token'`,
		f.tenantID, f.appID, device.DeviceID).Scan(&owner)
	if err != nil || owner != b {
		t.Fatalf("expected token owner %q, got %q (%v)", b, owner, err)
	}
}
