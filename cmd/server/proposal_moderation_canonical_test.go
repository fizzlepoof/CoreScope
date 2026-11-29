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
