/* Public Region Scope proposal form logic. Browser global + CommonJS, no dependencies. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RegionProposalHelpers = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var maxSubmissionRequestBytes = 1048576;
  var maxProposalGeometryBytes = 262144;
  var maxProposalNameChars = 64;
  var maxProposalNoteChars = 2000;
  var proposalSubmissionEndpoint = '/api/proposals/hash-regions';
  var pendingProposalConfirmation = 'Proposal recorded for administrator review — approval is pending. ' +
    'It becomes a published hash region only once an administrator approves it; visitors cannot see pending proposals.';

  function normalizeProposalName(raw) {
    var name = String(raw == null ? '' : raw).trim();
    if (!name) return '';
    return name.charAt(0) === '#' ? name : '#' + name;
  }

  function utf8Bytes(value) {
    return new TextEncoder().encode(String(value == null ? '' : value)).length;
  }

  function parseProposalDocument(text) {
    var trimmed = String(text == null ? '' : text).trim();
    if (!trimmed) throw new Error('GeoJSON is required.');
    var parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error('GeoJSON must be valid JSON: ' + String(error.message).slice(0, 120));
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('GeoJSON must contain a Polygon or MultiPolygon.');
    }
    var kind = String(parsed.type == null ? '' : parsed.type);
    if (kind !== 'Polygon' && kind !== 'MultiPolygon' && kind !== 'Feature' && kind !== 'FeatureCollection') {
      throw new Error('GeoJSON type must be Polygon or MultiPolygon (got "' + kind + '").');
    }
    return parsed;
  }

  function bareProposalGeometry(parsed, helpers) {
    var geometry = helpers.parseGeoJSONGeometry(parsed);
    if (!geometry || (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') ||
        !Array.isArray(geometry.coordinates) || !geometry.coordinates.length) {
      throw new Error('GeoJSON must contain a Polygon or MultiPolygon.');
    }
    return { type: geometry.type, coordinates: geometry.coordinates };
  }

  function proposalRings(geometry) {
    if (geometry.type === 'MultiPolygon') return [].concat.apply([], geometry.coordinates);
    return Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
  }

  function proposalVertexCount(geometry) {
    var vertices = 0;
    proposalRings(geometry).forEach(function (ring) {
      if (Array.isArray(ring)) vertices += ring.length;
    });
    return vertices;
  }

  function proposalBounds(geometry) {
    var south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
    proposalRings(geometry).forEach(function (ring) {
      if (!Array.isArray(ring)) return;
      ring.forEach(function (position) {
        if (!Array.isArray(position) || position.length < 2) return;
        var lon = Number(position[0]), lat = Number(position[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        if (lat < south) south = lat;
        if (lat > north) north = lat;
        if (lon < west) west = lon;
        if (lon > east) east = lon;
      });
    });
    if (south === Infinity) return null;
    return { south: south, west: west, north: north, east: east };
  }

  function buildProposalCandidate(documentText, name, parentName, note, definitions, helpers) {
    var parsed = parseProposalDocument(documentText);
    var geometry = bareProposalGeometry(parsed, helpers);
    var normalized = normalizeProposalName(name);
    var parent = normalizeProposalName(parentName);
    var noteText = String(note == null ? '' : note).trim();
    var geometryJSON = JSON.stringify(geometry);
    var geometryBytes = utf8Bytes(geometryJSON);
    var problems = [];
    if (!normalized) {
      problems.push('hash region name is required');
    } else if (normalized.length > maxProposalNameChars) {
      problems.push('hash region name "' + normalized + '" exceeds ' + maxProposalNameChars + ' characters');
    }
    if (parent && parent === normalized) {
      problems.push('hash region "' + normalized + '" cannot be its own parent');
    }
    if (parent) {
      var approvedNames = new Set((definitions || []).map(function (definition) {
        return definition && definition.name ? definition.name : '';
      }));
      if (!approvedNames.has(parent)) {
        problems.push('selected parent "' + parent + '" is not an approved hash region');
      }
    }
    if (noteText.length > maxProposalNoteChars) {
      problems.push('proposal note exceeds ' + maxProposalNoteChars + ' characters');
    }
    if (geometryBytes > maxProposalGeometryBytes) {
      problems.push('geometry exceeds the ' + maxProposalGeometryBytes + ' byte proposal size cap');
    }
    return {
      candidate: { name: normalized, parentName: parent, note: noteText, geometry: geometry },
      preview: {
        vertexCount: proposalVertexCount(geometry),
        approvedBoundaryCount: (definitions || []).length,
        geometryBytes: geometryBytes,
        bounds: proposalBounds(geometry),
      },
      problems: problems,
    };
  }

  function submissionPayload(candidate, submissionKey) {
    var payload = {
      name: String(candidate.name || ''),
      parentName: String(candidate.parentName || ''),
      note: String(candidate.note || ''),
      geometry: candidate.geometry,
      submissionKey: String(submissionKey || ''),
    };
    var geometryBytes = utf8Bytes(JSON.stringify(payload.geometry));
    if (geometryBytes > maxProposalGeometryBytes) {
      throw new Error('geometry exceeds the ' + maxProposalGeometryBytes + ' byte proposal size cap');
    }
    var requestBytes = utf8Bytes(JSON.stringify(payload));
    if (requestBytes > maxSubmissionRequestBytes) {
      throw new Error('submission payload exceeds the ' + maxSubmissionRequestBytes + ' byte request cap');
    }
    return payload;
  }

  function newSubmissionKey() {
    var alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var token = '';
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var bytes = crypto.getRandomValues(new Uint8Array(24));
      for (var index = 0; index < bytes.length; index += 1) token += alphabet.charAt(bytes[index] % alphabet.length);
      return token;
    }
    while (token.length < 24) token += Math.random().toString(36).slice(2);
    return token.slice(0, 24);
  }

  function pendingConfirmationText(response) {
    var provided = response && typeof response.confirmation === 'string' ? response.confirmation.trim() : '';
    return provided || pendingProposalConfirmation;
  }

  function visitorSubmissionError(status, message) {
    var code = Number(status);
    if (code === 413 || code === 429) return 'Pending hash region proposal capacity is full right now — try again later.';
    if (code >= 500) return 'Your proposal could not be recorded. Try again.';
    var text = String(message == null ? '' : message).trim();
    return text || 'Your proposal could not be accepted.';
  }

  return {
    parseProposalDocument: parseProposalDocument,
    buildProposalCandidate: buildProposalCandidate,
    submissionPayload: submissionPayload,
    newSubmissionKey: newSubmissionKey,
    pendingConfirmationText: pendingConfirmationText,
    visitorSubmissionError: visitorSubmissionError,
    proposalSubmissionEndpoint: proposalSubmissionEndpoint,
    maxSubmissionRequestBytes: maxSubmissionRequestBytes,
    maxProposalGeometryBytes: maxProposalGeometryBytes,
    maxProposalNameChars: maxProposalNameChars,
    maxProposalNoteChars: maxProposalNoteChars,
  };
});
