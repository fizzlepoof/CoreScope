#!/usr/bin/env node
'use strict';
const { fromRepositoryRoot } = require('../helpers/repository-root');

const assert = require('assert');
const fs = require('fs');
const core = require(fromRepositoryRoot('public', 'admin', 'hash-regions.js'));

const queue = {
  pendingCount: 2,
  total: 5,
  offset: 0,
  limit: 50,
  proposals: [
    {
      proposalId: 4, proposalName: '#new bay', parentName: '#existing bay',
      note: 'visitor source note', noteRedacted: false,
      geometryJson: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}',
      status: 'pending', revision: 1, submittedAt: '2026-11-20T09:00:00+00:00',
      updatedAt: '2026-11-20T09:00:00+00:00',
    },
    {
      proposalId: 6, proposalName: '#quiet cove', parentName: '',
      note: 'masked text', noteRedacted: true,
      geometryJson: '', status: 'rejected', revision: 3,
      submittedAt: '2026-11-19T08:00:00+00:00', updatedAt: '2026-11-20T10:00:00+00:00',
    },
  ],
  approved: [
    { name: '#existing bay', parentName: '', geometryJson: '{"type":"Polygon","coordinates":[[[9,9],[10,9],[10,10],[9,9]]]}' },
  ],
};
assert.equal(core.proposalQueueSummary(queue), 'Pending proposals: 2 of 5 recorded.', 'queue status counts pending and total threads');
assert.equal(core.proposalQueueSummary({ pendingCount: 0, total: 0 }), 'No proposal threads recorded.', 'empty queue says so plainly');
assert.equal(core.proposalDisplayNote({ note: 'masked text', noteRedacted: true }), 'Note redacted.', 'redacted head note shows a tombstone, never the masked text');
assert.equal(core.proposalDisplayNote({ note: 'visitor source note', noteRedacted: false }), 'visitor source note', 'plain note survives verbatim for admin review');
const history = [
  { eventId: 1, kind: 'submitted', actorType: 'visitor', actorLabel: '', note: 'visitor source note', redacted: false, snapshotName: '#new bay' },
  { eventId: 2, kind: 'approve', actorType: 'admin', actorLabel: 'mod', note: '', redacted: false, snapshotName: '#new bay' },
  { eventId: 3, kind: 'reject', actorType: 'admin', actorLabel: 'mod', note: 'duplicate of existing bay', redacted: false, snapshotName: '#quiet cove' },
  { eventId: 4, kind: 'redaction', actorType: 'admin', actorLabel: 'mod', note: 'masked email contact', redacted: true, snapshotName: '#quiet cove' },
];
assert.equal(core.proposalEventTombstone(history[3]), '[redacted — reason retained in this row]', 'redaction tombstone marks the row without erasing identity');
assert.equal(core.proposalEventTombstone(history[2]), 'duplicate of existing bay', 'admin rejection reason stays readable in permanent history');
assert.deepEqual(core.proposalEventView(history[1]), ['approve', 'mod', ''], 'admin decisions stay attributed to the acting administrator');
assert.equal(core.proposalHistoryPath(4), '/api/admin/proposals/hash-regions/4', 'history path keeps the numeric thread id in the URL tail');
assert.throws(() => core.proposalHistoryPath('4; inject'), /numeric/, 'non-numeric thread ids cannot smuggle a history path');
assert.throws(() => core.proposalActionPath('delete'), /unknown moderation action/, 'unknown moderation actions are refused');
assert.equal(core.proposalActionPath('reject'), '/api/admin/proposals/hash-regions/reject', 'reject posts to the moderation endpoint');
assert.equal(core.proposalDecisionText({ proposalId: 4, proposalName: '#new bay', revision: 2, status: 'approved' }),
  'Thread #new bay settled as approved at revision 2.', 'decision confirmation reports the settled state without promising publication timing');

const adminHTML = fs.readFileSync(fromRepositoryRoot('public', 'admin', 'hash-regions.html'), 'utf8');
const adminJS = fs.readFileSync(fromRepositoryRoot('public', 'admin', 'hash-regions.js'), 'utf8');
assert.match(adminHTML, /id="proposal-review-section"/, 'admin area carries a proposal review section');
assert.match(adminHTML, /id="proposal-queue-status"[^>]*role="status"/, 'queue count is announced to assistive tech');
assert.match(adminHTML, /id="proposal-queue-list"/, 'queue rows render into a dedicated container');
assert.match(adminHTML, /id="proposal-reject-reason"/, 'rejection exposes a required admin reason field');
assert.match(adminHTML, /id="proposal-comment-form"/, 'discussion comments live in an explicit form');
assert.match(adminHTML, /id="proposal-redact-note-btn"/, 'head-note redaction is an explicit control');
assert.match(adminHTML, /id="proposal-event-redact-btn"/, 'history redaction is a separate control');
assert.match(adminJS, /fetchJSON\('\/api\/admin\/proposals\/hash-regions'/, 'queue loads through the authenticated CSRF-aware fetch only');
assert.match(adminJS, /proposalQueueSummary\(/, 'queue status renders through the shared summary helper');
assert.match(adminJS, /proposalDisplayNote\(/, 'head notes render with redaction tombstones');
assert.match(adminJS, /proposalLayer/, 'candidate geometry previews on its own review layer');
assert.match(adminJS, /L\.geoJSON\(proposalGeometry/, 'the stored candidate boundary is drawn on the map');
assert.match(adminJS, /core\.proposalHistoryPath\(/, 'thread history fetches through the validating path helper');
assert.match(adminJS, /proposalEventTombstone\(/, 'history rows display redaction tombstones');
assert.match(adminJS, /expectedRevision/, 'moderation writes carry the revision the admin read so concurrent edits conflict instead of overwrite');
assert.match(adminJS, /proposalDecisionText\(/, 'decisions confirm the settled thread state');
assert.doesNotMatch(adminJS, /window\.location[\s\S]{0,40}proposal-queue/, 'the private queue never navigates away on reload failure');
console.log('admin hash-region proposal queue, discussion, and history UI contracts hold');
process.exit(0);
