package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/admindb"
)

// PRO-1427 finding 9: an ordinary editor save must never erase a region that
// was approved through the proposal queue while the editor's list was open.
// The full-replace PUT boundary has to use the same compare-and-replace
// facility the merge import already uses (ReplaceHashRegionDefinitionsIfUnchanged),
// so a stale client snapshot conflicts instead of silently dropping the
// concurrently published definition. Public proof surface: the REGISTERED
// handlers only — GET/PUT /api/admin/hash-regions and the approve POST —
// with persisted readback through the store, exactly mirroring one admin's
// approve-then-ordinary-save session.

// editorSnapshot is what the admin editor page holds after its GET: the
// definition list plus the saveRevision token that a later PUT must echo back.
// The token is the whole compare-and-replace contract (finding 9) — a PUT
// composed from an old snapshot carries the OLD token, and any publish since
// the GET (a proposal approval, another admin's save) moved the live revision
// past it, so the store refuses instead of erasing.
type editorSnapshot struct {
	HashRegionDefinitions []hashRegionDefinitionPayload `json:"hashRegionDefinitions"`
	SaveRevision          int64                         `json:"saveRevision"`
}

func editorDefinitionsBody(t *testing.T, srv *Server) string {
	t.Helper()
	recorder := httptest.NewRecorder()
	srv.handleAdminGetHashRegions(recorder, httptest.NewRequest(http.MethodGet, "/api/admin/hash-regions", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("editor GET: want 200, got %d: %s", recorder.Code, recorder.Body.String())
	}
	var snapshot editorSnapshot
	if err := json.Unmarshal(recorder.Body.Bytes(), &snapshot); err != nil {
		t.Fatalf("decode editor snapshot: %v", err)
	}
	if snapshot.SaveRevision <= 0 {
		t.Fatalf("editor GET must carry a positive saveRevision, got %d: %s", snapshot.SaveRevision, recorder.Body.String())
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatalf("encode editor snapshot: %v", err)
	}
	return string(encoded)
}

func putEditorDefinitions(t *testing.T, srv *Server, session, csrf *http.Cookie, body string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/api/admin/hash-regions", strings.NewReader(body))
	if session != nil {
		req.AddCookie(session)
	}
	if csrf != nil {
		req.AddCookie(csrf)
		req.Header.Set(adminCSRFHeaderName, csrf.Value)
	}
	srv.requireAdmin(srv.requireCSRF(http.HandlerFunc(srv.handleAdminPutHashRegions))).ServeHTTP(recorder, req)
	return recorder
}

func approvedDefinitionNames(t *testing.T, srv *Server) map[string]admindb.HashRegionDefinition {
	t.Helper()
	definitions, err := srv.admin.ListHashRegionDefinitions()
	if err != nil {
		t.Fatalf("read approved definitions: %v", err)
	}
	byName := map[string]admindb.HashRegionDefinition{}
	for _, definition := range definitions {
		byName[definition.Name] = definition
	}
	return byName
}

func TestOrdinaryEditorSaveCannotEraseAJustApprovedProposal(t *testing.T) {
	srv := newTestAdminServer(t)
	pending := seedModeratedQueue(t, srv) // approved set: #coast; pending thread: new bay → #coast
	session, csrf := logModeratorIn(t, srv)

	// The admin's editor snapshot is loaded BEFORE the approval — exactly what
	// the one-page review+editor UI does: it carries #coast only, not the
	// thread that is about to be approved.
	editorSnapshot := editorDefinitionsBody(t, srv)

	approve := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(pending.ProposalID, pending.Revision))
	if approve.Code != http.StatusOK {
		t.Fatalf("approve visitor thread: want 200, got %d: %s", approve.Code, approve.Body.String())
	}

	// Ordinary save from the stale snapshot. A blind full replace erases the
	// just-approved #new bay while history still says approved; the compare-
	// and-replace boundary must refuse with a conflict instead.
	staleSave := putEditorDefinitions(t, srv, session, csrf, editorSnapshot)
	if staleSave.Code != http.StatusConflict {
		t.Fatalf("stale ordinary save after approval: want 409, got %d: %s",
			staleSave.Code, staleSave.Body.String())
	}

	stored := approvedDefinitionNames(t, srv)
	if _, ok := stored["#new bay"]; !ok {
		t.Fatalf("a refused ordinary save must leave the approved proposal published; approved set = %v", stored)
	}
	if _, ok := stored["#coast"]; !ok {
		t.Errorf("the pre-existing approved region must survive the conflict, got %v", stored)
	}

	// The conflict is recoverable: the admin reloads (server state now carries
	// both regions) and an ordinary save from the fresh snapshot succeeds.
	freshSnapshot := editorDefinitionsBody(t, srv)
	freshSave := putEditorDefinitions(t, srv, session, csrf, freshSnapshot)
	if freshSave.Code != http.StatusOK {
		t.Fatalf("ordinary save from a fresh snapshot: want 200, got %d: %s",
			freshSave.Code, freshSave.Body.String())
	}
	stored = approvedDefinitionNames(t, srv)
	if _, ok := stored["#new bay"]; !ok {
		t.Fatalf("the approved proposal must survive a clean save, got %v", stored)
	}
}

func TestInterleavedEditorSaveAndApprovalPreserveEveryAcceptedRegion(t *testing.T) {
	srv := newTestAdminServer(t)
	pending := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	// Two admins share one page state: the editor snapshot and the review
	// queue both loaded when only #coast existed.
	editorSnapshot := editorDefinitionsBody(t, srv)

	// Admin B approves through the registered handler.
	approve := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(pending.ProposalID, pending.Revision))
	if approve.Code != http.StatusOK {
		t.Fatalf("interleaved approval: want 200, got %d: %s", approve.Code, approve.Body.String())
	}

	// Admin A's ordinary PUT lands AFTER the approval but was composed from
	// the pre-approval snapshot. One side must conflict; neither may lose a
	// region both histories agree on.
	interleaved := putEditorDefinitions(t, srv, session, csrf, editorSnapshot)
	if interleaved.Code != http.StatusConflict {
		t.Fatalf("interleaved stale PUT: want 409, got %d: %s",
			interleaved.Code, interleaved.Body.String())
	}

	stored := approvedDefinitionNames(t, srv)
	if _, ok := stored["#coast"]; !ok {
		t.Errorf("the original approved region must survive the interleaving, got %v", stored)
	}
	if _, ok := stored["#new bay"]; !ok {
		t.Fatalf("the approved proposal must never be erased by a stale full replace, got %v", stored)
	}

	// The permanent record agrees with storage: history says approved and the
	// definition table carries the published boundary.
	history := getModeration(t, srv, session, fmt.Sprintf(
		"/api/admin/proposals/hash-regions/%d", pending.ProposalID), srv.handleAdminProposalHistory)
	if history.Code != http.StatusOK {
		t.Fatalf("approved thread history after conflict: want 200, got %d: %s", history.Code, history.Body.String())
	}
	page := decodeHistoryPage(t, history)
	approveSeen := false
	for _, event := range page.Events {
		if event.Kind == "approve" && event.ActorLabel == "mod" {
			approveSeen = true
		}
	}
	if !approveSeen {
		t.Errorf("history must keep the attributed approve event alongside the surviving definition, got %+v", page.Events)
	}
}

// queueSaveRevisionFromReadback proves the finding-9 client-state clause at the
// boundary the one-page review UI actually uses: after an approval publishes a
// region and the stale ordinary save conflicts, the proposal queue readback the
// admin page already polls must itself carry the CURRENT saveRevision token.
// Without it the shared editor snapshot stays silently stale after every
// approval — the client would need a separate definitions reload to recover,
// which is exactly the state-invalidation gap finding 9 names. The token in
// the queue response must equal the live store revision so a subsequent PUT
// composed from refreshed state succeeds instead of conflicting again.
func TestQueueReadbackAfterApprovalConflictCarriesFreshSaveRevision(t *testing.T) {
	srv := newTestAdminServer(t)
	pending := seedModeratedQueue(t, srv)
	session, csrf := logModeratorIn(t, srv)

	approve := postModeration(t, srv, session, csrf,
		"/api/admin/proposals/hash-regions/approve", srv.handleAdminProposalApprove,
		decisionPayload(pending.ProposalID, pending.Revision))
	if approve.Code != http.StatusOK {
		t.Fatalf("approve: want 200, got %d: %s", approve.Code, approve.Body.String())
	}

	live, err := srv.admin.GetHashRegionsSaveRevision()
	if err != nil {
		t.Fatalf("live save revision: %v", err)
	}
	if live <= 0 {
		t.Fatalf("approval must advance a positive saveRevision, got %d", live)
	}

	queue := getModeration(t, srv, session,
		"/api/admin/proposals/hash-regions?status=all", srv.handleAdminProposalQueue)
	if queue.Code != http.StatusOK {
		t.Fatalf("queue readback after approval: want 200, got %d: %s", queue.Code, queue.Body.String())
	}
	var refreshed struct {
		SaveRevision *int64 `json:"saveRevision"`
	}
	if decodeErr := json.Unmarshal(queue.Body.Bytes(), &refreshed); decodeErr != nil {
		t.Fatalf("decode queue readback: %v", decodeErr)
	}
	if refreshed.SaveRevision == nil {
		t.Fatalf("queue readback after a hash_regions publish must expose the current saveRevision token, got none: %s",
			queue.Body.String())
	}
	if *refreshed.SaveRevision != live {
		t.Fatalf("queue readback saveRevision must equal the live revision %d, got %d", live, *refreshed.SaveRevision)
	}

	// The refreshed token is usable immediately: a PUT composed from it lands
	// instead of conflicting again, so the conflict path never traps the page.
	// Compose the ordinary save from the APPROVED set the queue readback just
	// exposed (boundaries are never dropped — they are the editor's own
	// orientation map) plus the refreshed token.
	recovered := struct {
		HashRegionDefinitions []hashRegionDefinitionPayload `json:"hashRegionDefinitions"`
		SaveRevision          int64                         `json:"saveRevision"`
	}{
		HashRegionDefinitions: []hashRegionDefinitionPayload{
			{Name: "#coast"},
			{Name: "#new bay", ParentName: "#coast"},
		},
		SaveRevision: *refreshed.SaveRevision,
	}
	encoded, encErr := json.Marshal(recovered)
	if encErr != nil {
		t.Fatalf("encode refreshed save: %v", encErr)
	}
	retry := putEditorDefinitions(t, srv, session, csrf, string(encoded))
	if retry.Code != http.StatusOK {
		t.Fatalf("ordinary save composed from the queue-refreshed token: want 200, got %d: %s",
			retry.Code, retry.Body.String())
	}
	stored := approvedDefinitionNames(t, srv)
	if _, ok := stored["#new bay"]; !ok {
		t.Fatalf("the recovered save must preserve the approved proposal, got %v", stored)
	}
}
