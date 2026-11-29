package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/admindb"
)

// PRO-1427 finding 7: correction and approval must apply the SAME canonical
// definition rules the ordinary admin editor enforces (routes.go
// normalizeHashRegionName, maxHashRegionNameLen, maxHashRegionEntries), not a
// proposal-only subset. A moderation path that only trims names lets raw
// unnormalized values into permanent history and publishes them straight into
// hash_regions, which is exactly how "corrected bay" (no '#') used to ship.

func TestCanonicalCorrectionNormalizesAndLimitsNames(t *testing.T) {
	srv := newTestAdminServer(t)
	seeded := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	longName := "#n" + strings.Repeat("o", maxHashRegionNameLen)
	stale := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/revise", srv.handleAdminProposalRevise,
		revisePayload(seeded.ProposalID, seeded.Revision, longName, barePolygonA()))
	if stale.Code != http.StatusBadRequest {
		t.Fatalf("over-length correction name: want 400, got %d: %s", stale.Code, stale.Body.String())
	}
	if !strings.Contains(stale.Body.String(), fmt.Sprintf("%d characters", maxHashRegionNameLen)) {
		t.Errorf("over-length refusal must name the canonical limit: %q", stale.Body.String())
	}
	untouched, readErr := srv.admin.GetHashRegionProposal(seeded.ProposalID)
	if readErr != nil {
		t.Fatalf("read thread after refused correction: %v", readErr)
	}
	if untouched.Revision != seeded.Revision || untouched.ProposalName != seeded.ProposalName {
		t.Errorf("a refused correction must leave the head untouched, got r%d %q",
			untouched.Revision, untouched.ProposalName)
	}

	corrected := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/revise", srv.handleAdminProposalRevise,
		revisePayload(seeded.ProposalID, seeded.Revision, "corrected bay", barePolygonA()))
	if corrected.Code != http.StatusOK {
		t.Fatalf("valid correction: want 200, got %d: %s", corrected.Code, corrected.Body.String())
	}
	updated := decodeModerationResult(t, corrected)
	if updated.ProposalName != "#corrected bay" {
		t.Errorf("correction must store the canonically normalized name, got %q", updated.ProposalName)
	}
	if updated.Revision != seeded.Revision+1 {
		t.Errorf("correction must land as a new version, got revision %d", updated.Revision)
	}
}

func TestCanonicalCorrectionRejectsNormalizedApprovedCollision(t *testing.T) {
	srv := newTestAdminServer(t)
	seeded := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	// The seeded approved set carries #coast; a correction to the unnormalized
	// spelling "coast" is the SAME canonical name and must conflict instead of
	// minting a pending thread that duplicates an approved region.
	collision := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/revise", srv.handleAdminProposalRevise,
		revisePayload(seeded.ProposalID, seeded.Revision, "coast", barePolygonA()))
	if collision.Code != http.StatusConflict {
		t.Fatalf("normalized approved-name collision: want 409, got %d: %s", collision.Code, collision.Body.String())
	}

	// A distinct name still corrects cleanly (self-collision must not fire).
	fresh := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/revise", srv.handleAdminProposalRevise,
		revisePayload(seeded.ProposalID, seeded.Revision, "#new bay", barePolygonB()))
	if fresh.Code != http.StatusOK {
		t.Fatalf("self-correction under the same name: want 200, got %d: %s", fresh.Code, fresh.Body.String())
	}
	if got := decodeModerationResult(t, fresh); got.Revision != seeded.Revision+1 {
		t.Errorf("clean correction must version the thread, got revision %d", got.Revision)
	}
}

func TestCanonicalApprovalEnforcesCapacityAtomically(t *testing.T) {
	srv := newTestAdminServer(t)
	definitions := make([]admindb.HashRegionDefinition, maxHashRegionEntries)
	for i := range definitions {
		definitions[i] = admindb.HashRegionDefinition{
			Name:         fmt.Sprintf("#region%03d", i),
			GeometryJSON: barePolygonB(),
		}
	}
	if err := srv.admin.ReplaceHashRegionDefinitions(definitions); err != nil {
		t.Fatalf("seed %d approved definitions: %v", maxHashRegionEntries, err)
	}
	proposed, recordErr := srv.admin.RecordHashRegionProposal("new bay", "", "at capacity", barePolygonA(), "visitor-one")
	if recordErr != nil {
		t.Fatalf("seed pending thread at capacity: %v", recordErr)
	}
	session, csrf := logModeratorIn(t, srv)

	approved := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(proposed.ProposalID, proposed.Revision))
	if approved.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("approval at the %d-region cap: want 413, got %d: %s",
			maxHashRegionEntries, approved.Code, approved.Body.String())
	}

	// Atomicity: the refusal must not publish a definition, decide the thread,
	// or append an approval event.
	live, listErr := srv.admin.ListHashRegionDefinitions()
	if listErr != nil {
		t.Fatalf("list definitions after refused approval: %v", listErr)
	}
	for _, definition := range live {
		if definition.Name == "#new bay" {
			t.Fatalf("refused approval must publish nothing, but #new bay is in hash_regions")
		}
	}
	if len(live) != maxHashRegionEntries {
		t.Errorf("refused approval must leave the approved set untouched, got %d rows", len(live))
	}
	settled, readErr := srv.admin.GetHashRegionProposal(proposed.ProposalID)
	if readErr != nil {
		t.Fatalf("read thread after refused approval: %v", readErr)
	}
	if settled.Status != "pending" || settled.Revision != proposed.Revision {
		t.Errorf("refused approval must leave the thread pending at its revision, got %s r%d",
			settled.Status, settled.Revision)
	}
	history, historyErr := srv.admin.ListHashRegionProposalEvents(proposed.ProposalID, 50, 0)
	if historyErr != nil {
		t.Fatalf("read events after refused approval: %v", historyErr)
	}
	for _, event := range history {
		if event.Kind == "approve" {
			t.Errorf("refused approval must append no approve event: %+v", event)
		}
	}

	// One slot freed: the same approval now succeeds, proving the gate is the
	// capacity and not a permanent lockout.
	trimmed := definitions[:maxHashRegionEntries-1]
	if err := srv.admin.ReplaceHashRegionDefinitions(trimmed); err != nil {
		t.Fatalf("free one approved slot: %v", err)
	}
	retry := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(proposed.ProposalID, proposed.Revision))
	if retry.Code != http.StatusOK {
		t.Fatalf("approval with a free slot: want 200, got %d: %s", retry.Code, retry.Body.String())
	}
	var published struct {
		ProposalName string `json:"proposalName"`
		Status       string `json:"status"`
	}
	if err := json.Unmarshal(retry.Body.Bytes(), &published); err != nil {
		t.Fatalf("decode approval: %v body: %s", err, retry.Body.String())
	}
	if published.ProposalName != "#new bay" || published.Status != "approved" {
		t.Errorf("approval below capacity must publish the normalized name, got %+v", published)
	}
}

// TestCanonicalReopenRejectsNameClaimedAfterRejection proves that reopening a
// rejected thread rechecks the canonical name rules in the SAME transaction:
// if an approved region or another pending thread claimed the name while this
// thread sat rejected, the reopen must conflict instead of stacking a second
// live candidate for one name — the same uniqueness invariant Record and
// Revise enforce.
func TestCanonicalReopenRejectsNameClaimedAfterRejection(t *testing.T) {
	srv := newTestAdminServer(t)
	seeded := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	rejectedW := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reject", srv.handleAdminProposalReject,
		rejectionPayload(seeded.ProposalID, seeded.Revision, "needs a redraw"))
	if rejectedW.Code != http.StatusOK {
		t.Fatalf("seed rejection: want 200, got %d: %s", rejectedW.Code, rejectedW.Body.String())
	}
	rejected := decodeModerationResult(t, rejectedW)

	// While rejected, the name is free: a fresh visitor thread claims it.
	claimant, claimErr := srv.admin.RecordHashRegionProposal(
		seeded.ProposalName, "", "claimed while rejected", barePolygonB(), "visitor-two")
	if claimErr != nil {
		t.Fatalf("second visitor claims the freed name: %v", claimErr)
	}

	reopened := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reopen", srv.handleAdminProposalReopen,
		decisionPayload(seeded.ProposalID, rejected.Revision))
	if reopened.Code != http.StatusConflict {
		t.Fatalf("reopen onto a name another pending thread holds: want 409, got %d: %s",
			reopened.Code, reopened.Body.String())
	}

	// Atomicity: the refused reopen leaves the thread rejected at its revision.
	settled, readErr := srv.admin.GetHashRegionProposal(seeded.ProposalID)
	if readErr != nil {
		t.Fatalf("read thread after refused reopen: %v", readErr)
	}
	if settled.Status != "rejected" || settled.Revision != rejected.Revision {
		t.Errorf("refused reopen must leave the thread rejected at its revision, got %s r%d",
			settled.Status, settled.Revision)
	}

	// The claim is later removed; the same reopen then succeeds, proving the
	// refusal is the live name claim and not a permanent lockout.
	if err := srv.admin.ReplaceHashRegionDefinitions(
		[]admindb.HashRegionDefinition{{Name: "#coast", GeometryJSON: barePolygonB()}}); err != nil {
		t.Fatalf("reseed approved set: %v", err)
	}
	// Dropping the claimant from pending requires a decision on it; reject it.
	rejectClaimW := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reject", srv.handleAdminProposalReject,
		rejectionPayload(claimant.ProposalID, claimant.Revision, "yielded the name"))
	if rejectClaimW.Code != http.StatusOK {
		t.Fatalf("reject the claimant: want 200, got %d: %s", rejectClaimW.Code, rejectClaimW.Body.String())
	}
	retry := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reopen", srv.handleAdminProposalReopen,
		decisionPayload(seeded.ProposalID, rejected.Revision))
	if retry.Code != http.StatusOK {
		t.Fatalf("reopen once the name frees: want 200, got %d: %s", retry.Code, retry.Body.String())
	}
	revived := decodeModerationResult(t, retry)
	if revived.Status != "pending" || revived.Revision != rejected.Revision {
		t.Errorf("successful reopen restores the same version, got %s r%d", revived.Status, revived.Revision)
	}
}

// TestCanonicalReopenRespectsPendingCapacity proves reopening cannot smuggle a
// thread back into an already-full pending queue: the 200-thread cap Record
// enforces must be rechecked inside the reopen transaction, or visitors plus
// admins can push the queue past its bound through the moderation door.
func TestCanonicalReopenRespectsPendingCapacity(t *testing.T) {
	srv := newTestAdminServer(t)
	seeded := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	rejectedW := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reject", srv.handleAdminProposalReject,
		rejectionPayload(seeded.ProposalID, seeded.Revision, "parked outside the queue"))
	if rejectedW.Code != http.StatusOK {
		t.Fatalf("seed rejection: want 200, got %d: %s", rejectedW.Code, rejectedW.Body.String())
	}
	rejected := decodeModerationResult(t, rejectedW)

	// Fill the pending queue to exactly its canonical cap. The store-side cap
	// is unexported, so it is mirrored here and pinned by an explicit probe:
	// one more than the mirror must already be refused at submission time,
	// which proves the fill loop stopped at the real bound.
	const pendingCap = 200
	probeOverflow, probeErr := srv.admin.RecordHashRegionProposal(
		"#cap-probe", "", "probe", barePolygonA(), "cap-probe")
	if probeErr != nil {
		t.Fatalf("seed cap probe: %v", probeErr)
	}
	// Pending math: the rejected seed does not count. Probe + fillers reach
	// exactly the cap while the probe is still pending, which the overflow
	// probe below pins; rejecting the probe keeps the queue AT the cap, so
	// the reopen faces a full queue and must be refused.
	for i := 0; i < pendingCap-1; i++ {
		name := fmt.Sprintf("#filler %03d", i)
		if _, fillErr := srv.admin.RecordHashRegionProposal(
			name, "", "filler", barePolygonA(), fmt.Sprintf("filler-%03d", i)); fillErr != nil {
			t.Fatalf("fill pending queue to %d: %v", i+2, fillErr)
		}
	}
	if _, overErr := srv.admin.RecordHashRegionProposal(
		"#cap-overflow", "", "overflow", barePolygonA(), "cap-overflow"); overErr == nil {
		t.Fatalf("pending cap mirror is wrong: a %dth thread was accepted (probe still pending)", pendingCap)
	}
	if _, dropErr := srv.admin.RejectHashRegionProposal(
		probeOverflow.ProposalID, probeOverflow.Revision, "probe released", 8, "admin-two"); dropErr != nil {
		t.Fatalf("release the cap probe: %v", dropErr)
	}
	// Releasing the probe freed one pending slot; refill it so the queue sits
	// at exactly the cap when the reopen is attempted. The overflow probe
	// above already pinned that Record refuses the (cap+1)-th thread, so this
	// insertion succeeding also proves the queue is genuinely at the bound.
	if _, refillErr := srv.admin.RecordHashRegionProposal(
		"#cap-refill", "", "refill", barePolygonA(), "cap-refill"); refillErr != nil {
		t.Fatalf("refill the freed pending slot: %v", refillErr)
	}

	reopened := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reopen", srv.handleAdminProposalReopen,
		decisionPayload(seeded.ProposalID, rejected.Revision))
	if reopened.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("reopen into a full pending queue: want 413, got %d: %s",
			reopened.Code, reopened.Body.String())
	}

	settled, readErr := srv.admin.GetHashRegionProposal(seeded.ProposalID)
	if readErr != nil {
		t.Fatalf("read thread after refused reopen: %v", readErr)
	}
	if settled.Status != "rejected" || settled.Revision != rejected.Revision {
		t.Errorf("refused reopen must leave the thread rejected at its revision, got %s r%d",
			settled.Status, settled.Revision)
	}

	// One pending slot freed by approving a filler: the same reopen succeeds.
	queueW := getModeration(t, srv, session, "/api/admin/proposals/hash-regions",
		srv.handleAdminProposalQueue)
	if decodeQueuePage(t, queueW).PendingCount != pendingCap {
		t.Fatalf("queue must sit at its cap before retry, got %d",
			decodeQueuePage(t, queueW).PendingCount)
	}
	page := decodeQueuePage(t, queueW)
	if len(page.Proposals) == 0 {
		t.Fatalf("expected pending proposals in the queue page")
	}
	filler := page.Proposals[0]
	approveW := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(filler.ProposalID, filler.Revision))
	if approveW.Code != http.StatusOK {
		t.Fatalf("approve one filler to free a slot: want 200, got %d: %s", approveW.Code, approveW.Body.String())
	}
	retry := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/reopen", srv.handleAdminProposalReopen,
		decisionPayload(seeded.ProposalID, rejected.Revision))
	if retry.Code != http.StatusOK {
		t.Fatalf("reopen with a free pending slot: want 200, got %d: %s", retry.Code, retry.Body.String())
	}
	if decodeModerationResult(t, retry).Status != "pending" {
		t.Errorf("retry reopen must restore pending")
	}
}
