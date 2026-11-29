/* Dedicated "Propose a Hash Region" page (route #/tools/propose-hash-region). */
(function () {
  'use strict';

  var map = null;
  var boundaryLayer = null;
  var proposalCandidateLayer = null;
  var definitions = [];
  var loadGeneration = 0;
  var definitionsCache = null;
  var definitionsCacheVersion = '';
  var definitionsPromise = null;
  var definitionsPromiseVersion = '';
  var proposalUploadText = '';
  var proposalFormSessionKey = '';
  var proposalFormSessionKeyCandidate = '';
  var reviewedProposalSnapshot = '';
  var proposalLatestRequestId = 0;
  var proposalLiveSubmissionSnapshot = '';
  var proposalUploadReadSeq = 0;
  var themeColorHandler = null;

  function element(id) { return document.getElementById(id); }

  function definitionsVersion() {
    try { return localStorage.getItem('corescope-hash-regions-version') || ''; } catch (_) { return ''; }
  }

  function color(token, fallback) {
    var value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    return value || fallback;
  }

  function initMap() {
    map = L.map('propose-map', { preferCanvas: true }).setView([35.85, -86.4], 7);
    if (typeof window._applyTilesToNodeMap === 'function') {
      window._applyTilesToNodeMap(map);
    } else {
      console.warn('[propose-hash-region] _applyTilesToNodeMap unavailable — using OSM fallback');
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '\u00a9 OpenStreetMap contributors', maxZoom: 19,
      }).addTo(map);
    }
    boundaryLayer = L.layerGroup().addTo(map);
    proposalCandidateLayer = L.layerGroup().addTo(map);
    showBoundaries();
  }

  function showBoundaries() {
    if (!boundaryLayer) return;
    boundaryLayer.clearLayers();
    definitions.forEach(function (definition) {
      if (!definition.geometry) return;
      var token = colorByName.get(definition.name) || color('--accent', 'currentColor');
      var probe = document.createElement('span');
      probe.style.color = token;
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      document.body.appendChild(probe);
      var renderedColor = getComputedStyle(probe).color;
      probe.remove();
      L.geoJSON(definition.geometry, {
        style: function () {
          return {
            color: renderedColor,
            weight: 1,
            fillOpacity: 0.04,
          };
        },
        interactive: false,
      }).addTo(boundaryLayer);
    });
  }

  var colorByName = new Map();

  function rebuildColorTable() {
    colorByName.clear();
    definitions.forEach(function (definition) {
      var token = color('--accent', 'currentColor');
      colorByName.set(definition.name, token);
    });
  }

  function renderLoadedDefinitions(body, generation) {
    if (generation !== loadGeneration) return;
    definitions = Array.isArray(body) ? body : [];
    definitions.sort(function (a, b) { return a.name.localeCompare(b.name); });
    rebuildColorTable();
    updateProposalParentSelector();
    showBoundaries();
  }

  function loadDefinitions(generation) {
    var status = element('propose-status');
    var version = definitionsVersion();
    if (definitionsCache && definitionsCacheVersion === version) {
      renderLoadedDefinitions(definitionsCache, generation);
      return Promise.resolve();
    }
    if (status) status.textContent = 'Loading saved region definitions\u2026';
    if (!definitionsPromise || definitionsPromiseVersion !== version) {
      definitionsPromiseVersion = version;
      definitionsPromise = fetch('/api/config/hash-region-definitions').then(function (response) {
        if (!response.ok) throw new Error('request failed (' + response.status + ')');
        return response.json();
      }).then(function (body) {
        var loaded = Array.isArray(body) ? body : [];
        if (definitionsVersion() === version) {
          definitionsCache = loaded;
          definitionsCacheVersion = version;
        }
        return loaded;
      }).finally(function () {
        if (definitionsPromiseVersion === version) definitionsPromise = null;
      });
    }
    return definitionsPromise.then(function (body) {
      if (generation !== loadGeneration) return;
      renderLoadedDefinitions(body, generation);
    }).catch(function (error) {
      if (generation !== loadGeneration) return;
      if (status) status.textContent = 'Could not load region definitions: ' + error.message;
    });
  }

  function proposalInputText() {
    var pasted = String(element('propose-paste').value || '').trim();
    if (pasted) return pasted;
    return String(proposalUploadText || '').trim();
  }

  function proposalParentValue() {
    var select = element('propose-parent');
    return select ? select.value : '';
  }

  function updateProposalParentSelector() {
    var select = element('propose-parent');
    if (!select) return;
    var previous = select.value;
    select.replaceChildren();
    var none = document.createElement('option');
    none.value = '';
    none.textContent = 'No parent';
    select.appendChild(none);
    definitions.forEach(function (definition) {
      var option = document.createElement('option');
      option.value = definition.name;
      option.textContent = definition.name;
      select.appendChild(option);
    });
    select.value = previous;
  }

  function renderProposalPreview(candidateGeometry) {
    if (!proposalCandidateLayer) return;
    proposalCandidateLayer.clearLayers();
    if (!candidateGeometry) return;
    showBoundaries();
    L.geoJSON(candidateGeometry, {
      style: function () {
        return {
          color: color('--region-scope-proposal-color', 'var(--accent)'),
          weight: 3,
          dashArray: '6 4',
          fillOpacity: 0.12,
        };
      },
      interactive: false,
    }).addTo(proposalCandidateLayer);
  }

  function fitProposalBounds(bounds) {
    if (!map || !bounds) return;
    map.fitBounds([[bounds.south, bounds.west], [bounds.north, bounds.east]], { weight: 0.2 });
  }

  function reviewProposal() {
    var status = element('propose-status');
    var confirmation = element('propose-confirmation');
    var submitBtn = element('propose-submit');
    proposalLiveSubmissionSnapshot = '';
    if (submitBtn) submitBtn.disabled = true;
    confirmation.textContent = '';
    var text = proposalInputText();
    if (!text) {
      renderProposalPreview(null);
      status.textContent = 'Paste GeoJSON or choose a GeoJSON file to preview a proposal.';
      return null;
    }
    try {
      var view = RegionProposalHelpers.buildProposalCandidate(text,
        element('propose-name').value, proposalParentValue(), element('propose-note').value,
        definitions, RegionScopeHelpers);
      renderProposalPreview(view.candidate.geometry);
      fitProposalBounds(view.preview.bounds);
      var problemText = view.problems.length ? ' Resolve these before submitting: ' + view.problems.join('; ') : '';
      status.textContent = 'Candidate "' + view.candidate.name + '" with parent ' +
        (view.candidate.parentName ? view.candidate.parentName : 'none') + ' \u00b7 ' + view.preview.vertexCount +
        ' ring positions \u00b7 ' + view.preview.approvedBoundaryCount +
        ' approved boundaries drawn for orientation. approval is pending until an administrator approves it.' +
        problemText;
      reviewedProposalSnapshot = proposalFormSnapshot();
      if (submitBtn) submitBtn.disabled = view.problems.length > 0;
      return view;
    } catch (error) {
      renderProposalPreview(null);
      status.textContent = 'Cannot preview the proposal: ' + error.message;
      return null;
    }
  }

  function proposalFormSnapshot() {
    var paste = element('propose-paste');
    var name = element('propose-name');
    var note = element('propose-note');
    return JSON.stringify([
      name ? String(name.value || '') : '',
      proposalParentValue(),
      note ? String(note.value || '') : '',
      String(paste ? paste.value || '' : '').trim() || String(proposalUploadText || '').trim(),
    ]);
  }

  function invalidateReviewedProposal() {
    reviewedProposalSnapshot = '';
    proposalLiveSubmissionSnapshot = '';
    var hadConfirmation = false;
    var confirmation = element('propose-confirmation');
    if (confirmation && confirmation.textContent) {
      confirmation.textContent = '';
      hadConfirmation = true;
    }
    var submitBtn = element('propose-submit');
    if (submitBtn) submitBtn.disabled = true;
    var status = element('propose-status');
    var showingReview = proposalCandidateLayer ||
      (status && /Candidate "|approval is pending|Cannot preview/.test(status.textContent));
    if (showingReview) {
      renderProposalPreview(null);
      if (status) {
        status.textContent = 'The proposal changed since it was checked. Review it again before submitting.';
      }
    } else if (hadConfirmation && status) {
      status.textContent = 'The proposal changed since it was submitted. Check a new candidate before submitting again.';
    }
  }

  function submitProposal() {
    var status = element('propose-status');
    var confirmation = element('propose-confirmation');
    if (!reviewedProposalSnapshot || reviewedProposalSnapshot !== proposalFormSnapshot()) {
      reviewedProposalSnapshot = '';
      status.textContent = 'The proposal changed since it was checked. Review it again before submitting.';
      return;
    }
    var view = reviewProposal();
    if (!view) return;
    if (view.problems.length) {
      status.textContent = 'Resolve the listed problems before submitting.';
      return;
    }
    var payload;
    try {
      var candidateJSON = JSON.stringify(view.candidate);
      if (!proposalFormSessionKey || proposalFormSessionKeyCandidate !== candidateJSON) {
        proposalFormSessionKey = RegionProposalHelpers.newSubmissionKey();
        proposalFormSessionKeyCandidate = candidateJSON;
      }
      payload = RegionProposalHelpers.submissionPayload(view.candidate, proposalFormSessionKey);
    } catch (error) {
      status.textContent = 'Submission refused: ' + error.message;
      return;
    }
    var submittedSnapshot = reviewedProposalSnapshot;
    var submittedKey = proposalFormSessionKey;
    var submittedKeyCandidate = proposalFormSessionKeyCandidate;
    reviewedProposalSnapshot = '';
    status.textContent = 'Submitting proposal\u2026';
    var requestId = ++proposalLatestRequestId;
    proposalLiveSubmissionSnapshot = submittedSnapshot;
    var mountGeneration = loadGeneration;
    var request = fetch(RegionProposalHelpers.proposalSubmissionEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    function completionOwnsPage() {
      if (mountGeneration !== loadGeneration) return false;
      if (proposalLatestRequestId !== requestId) return false;
      if (proposalLiveSubmissionSnapshot !== submittedSnapshot) return false;
      if (proposalFormSessionKeyCandidate !== submittedKeyCandidate) return false;
      return true;
    }
    request.then(function (response) {
      return response.json().catch(function () { return null; }).then(function (body) {
        if (!completionOwnsPage()) return;
        proposalLiveSubmissionSnapshot = '';
        if (response.ok) {
          if (proposalFormSessionKey === submittedKey &&
              proposalFormSessionKeyCandidate === submittedKeyCandidate) {
            proposalFormSessionKey = '';
            proposalFormSessionKeyCandidate = '';
          }
          confirmation.textContent = RegionProposalHelpers.pendingConfirmationText(body);
          if (body && body.proposalName) {
            confirmation.textContent += ' Recorded as ' + body.proposalName + ' at revision ' +
              body.revision + ' with status ' + body.status + '.';
          }
          status.textContent = 'Submitted for review. It won\'t appear on the map until approved.';
          return;
        }
        var message = body && body.error ? String(body.error) : '';
        confirmation.textContent = '';
        if (submittedSnapshot === proposalFormSnapshot()) reviewedProposalSnapshot = submittedSnapshot;
        status.textContent = 'Submission failed: ' +
          RegionProposalHelpers.visitorSubmissionError(response.status, message);
      });
    }).catch(function (error) {
      if (!completionOwnsPage()) return;
      proposalLiveSubmissionSnapshot = '';
      if (submittedSnapshot === proposalFormSnapshot()) reviewedProposalSnapshot = submittedSnapshot;
      status.textContent = 'Submission failed: ' + RegionProposalHelpers.visitorSubmissionError(0, error.message);
    });
  }

  function wireProposalFileInput() {
    var chooser = element('propose-file');
    if (!chooser) return;
    chooser.addEventListener('change', function (event) {
      var files = (event.target && event.target.files) || chooser.files;
      if (!files || !files.length) {
        proposalUploadText = '';
        invalidateReviewedProposal();
        return;
      }
      var readSeq = ++proposalUploadReadSeq;
      var mountGeneration = loadGeneration;
      var reader = new FileReader();
      reader.readAsText(files[0]);
      reader.onload = function () {
        if (proposalUploadReadSeq !== readSeq || mountGeneration !== loadGeneration) return;
        var liveFiles = (event.target && event.target.files) || chooser.files;
        if (!liveFiles || liveFiles[0] !== files[0]) return;
        if (String(element('propose-paste').value || '').trim()) {
          element('propose-status').textContent =
            'The pasted GeoJSON stays the candidate: it is newer than the file that just finished loading.';
          return;
        }
        proposalUploadText = String(reader.result == null ? '' : reader.result);
        invalidateReviewedProposal();
        reviewProposal();
      };
      reader.onerror = function () {
        if (proposalUploadReadSeq !== readSeq || mountGeneration !== loadGeneration) return;
        var liveFilesErr = (event.target && event.target.files) || chooser.files;
        if (!liveFilesErr || liveFilesErr[0] !== files[0]) return;
        proposalUploadText = '';
        invalidateReviewedProposal();
        element('propose-status').textContent = 'The selected file could not be read. Paste GeoJSON instead.';
      };
    });
  }

  registerPage('tools-propose-hash-region', {
    init: function (container) {
      var generation = ++loadGeneration;
      proposalUploadReadSeq++;
      reviewedProposalSnapshot = '';
      definitions = [];
      colorByName = new Map();
      proposalUploadText = '';
      proposalFormSessionKey = '';
      proposalFormSessionKeyCandidate = '';

      container.innerHTML =
        '<div class="propose-page">' +
          '<header class="propose-header">' +
            '<h2>Propose a Hash Region</h2>' +
            '<p>Anyone can propose a new named hash region by uploading a GeoJSON file or pasting GeoJSON. The preview draws the exact parsed candidate against the existing approved boundaries, and lists the name, parent and note the record will keep. Approval is pending: the proposal becomes a published hash region only after an administrator approves it, and visitors cannot see pending proposals.</p>' +
          '</header>' +
          '<div class="propose-layout">' +
            '<section class="propose-form-card" aria-labelledby="propose-form-title">' +
              '<h3 id="propose-form-title">Proposal details</h3>' +
              '<form id="propose-form">' +
                '<label for="propose-name">Region name</label>' +
                '<input id="propose-name" name="name" type="text" required>' +
                '<label for="propose-parent">Optional approved parent region</label>' +
                '<select id="propose-parent"><option value="">No parent</option></select>' +
                '<label for="propose-note">Optional note (max 2000 characters)</label>' +
                '<textarea id="propose-note" name="note" rows="3"></textarea>' +
                '<label for="propose-paste">Paste GeoJSON</label>' +
                '<textarea id="propose-paste" name="paste" rows="4" spellcheck="false"></textarea>' +
                '<label for="propose-file">Or choose a GeoJSON file</label>' +
                '<input id="propose-file" name="file" type="file" accept=".json,.geojson,application/json">' +
                '<button type="button" class="btn-secondary" id="propose-review">Preview proposal</button>' +
                '<button type="button" class="btn-secondary" id="propose-submit" disabled>Submit for review</button>' +
              '</form>' +
              '<p id="propose-status" role="status" aria-live="polite" class="propose-status">Preview shows the parsed candidate: confirm the name, parent and shape before submitting.</p>' +
              '<p id="propose-confirmation" role="status" aria-live="polite" class="propose-status"></p>' +
            '</section>' +
            '<section class="propose-map-card" aria-labelledby="propose-map-title">' +
              '<h3 id="propose-map-title">Proposed region</h3>' +
              '<p class="propose-help">The map shows existing approved boundaries. After checking your proposal, the preview draws the candidate geometry with a dashed outline.</p>' +
              '<div id="propose-map" role="application" aria-label="Map showing existing boundaries and proposal preview"></div>' +
            '</section>' +
          '</div>' +
        '</div>';

      wireProposalFileInput();
      ['propose-name', 'propose-parent', 'propose-note', 'propose-paste'].forEach(function (id) {
        var field = element(id);
        if (!field) return;
        field.addEventListener('input', invalidateReviewedProposal);
        field.addEventListener('change', invalidateReviewedProposal);
      });
      element('propose-review').addEventListener('click', function () { reviewProposal(); });
      element('propose-submit').addEventListener('click', function () { submitProposal(); });

      themeColorHandler = function () {
        rebuildColorTable();
        showBoundaries();
      };
      window.addEventListener('theme-changed', themeColorHandler);

      initMap();
      loadDefinitions(generation);
    },
    destroy: function () {
      loadGeneration++;
      proposalUploadReadSeq++;
      reviewedProposalSnapshot = '';
      if (themeColorHandler) { window.removeEventListener('theme-changed', themeColorHandler); themeColorHandler = null; }
      if (map) { map.remove(); map = null; }
      boundaryLayer = null;
      proposalCandidateLayer = null;
      proposalUploadText = '';
      proposalFormSessionKey = '';
      proposalFormSessionKeyCandidate = '';
    },
  });
})();
