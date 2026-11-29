#!/usr/bin/env node
'use strict';

// PRO-1716 browser validation: dedicated propose-hash-region page
// Tests: route discovery, tools-landing card, regions link, form rendering,
// map rendering, responsive layout, no duplicate form on region-scope.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..', '..', 'public');
const PORT = 18932;

// Minimal API mock — serves definitions and handles proposal POST
const definitions = [
  { name: '#test-region', color: '#12abef', description: 'Test region', geometry: { type: 'Polygon', coordinates: [[[-90, 34], [-81, 34], [-81, 37], [-90, 37], [-90, 34]]] } },
];

let proposalPosts = [];

const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');

  if (url.pathname === '/api/config/hash-region-definitions') {
    return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(definitions));
  }
  if (url.pathname === '/api/config/client') {
    return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      map: { tiles: { lightDefault: 'osm-standard', darkDefault: 'osm-dark', providers: { carto: { enabled: false }, osm: { enabled: true } } } },
    }));
  }
  if (url.pathname === '/api/proposals/hash-regions' && request.method === 'POST') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      proposalPosts.push(JSON.parse(body));
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        proposalId: 1, proposalName: '#test-region', status: 'pending', revision: 1,
        confirmation: 'Proposal recorded for administrator review — approval is pending.',
      }));
    });
    return;
  }

  // Serve static files
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.join(root, pathname);
  const ext = path.extname(filePath);
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json' };
  fs.readFile(filePath, (err, data) => {
    if (err) {
      return response.writeHead(404).end('Not found');
    }
    response.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    response.end(data);
  });
});

async function test(name, fn) {
  try {
    await fn();
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    console.error(`  \u2717 ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

async function run() {
  return new Promise((resolve) => {
    server.listen(PORT, async () => {
      console.log(`Test server running on http://localhost:${PORT}`);
      const browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
      });

      try {
        // Desktop test
        const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const desktopPage = await desktopCtx.newPage();

        // Mobile test
        const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const mobilePage = await mobileCtx.newPage();

        await runDesktopTests(desktopPage);
        await runMobileTests(mobilePage);
        await runProposalSubmissionTest(desktopPage);
        await runNoDuplicateFormTest(desktopPage);

        await browser.close();
      } finally {
        server.close();
        resolve();
      }
    });
  });
}

async function runDesktopTests(page) {
  console.log('\n=== Desktop (1280x800) ===');

  // Test 1: Tools landing card exists
  await page.goto(`http://localhost:${PORT}/#/tools`);
  await page.waitForSelector('.tools-card', { timeout: 5000 });
  const cards = await page.$$('.tools-card');
  assert.ok(cards.length >= 4, 'tools landing has at least 4 cards');
  const cardText = await page.$eval('.tools-card:nth-child(4)', el => el.textContent);
  assert.ok(cardText.includes('Propose a Hash Region'), 'fourth card is Propose a Hash Region');

  // Test 2: Navigate to the dedicated page
  await page.goto(`http://localhost:${PORT}/#/tools/propose-hash-region`);
  await page.waitForSelector('.propose-page', { timeout: 5000 });
  const title = await page.$eval('h2', el => el.textContent);
  assert.strictEqual(title, 'Propose a Hash Region', 'page title is correct');

  // Test 3: Form fields exist
  await page.waitForSelector('#propose-name', { timeout: 5000 });
  await page.waitForSelector('#propose-parent', { timeout: 5000 });
  await page.waitForSelector('#propose-note', { timeout: 5000 });
  await page.waitForSelector('#propose-paste', { timeout: 5000 });
  await page.waitForSelector('#propose-file', { timeout: 5000 });
  await page.waitForSelector('#propose-review', { timeout: 5000 });
  await page.waitForSelector('#propose-submit', { timeout: 5000 });

  // Test 4: Map container exists
  await page.waitForSelector('#propose-map', { timeout: 5000 });
  const mapVisible = await page.$eval('#propose-map', el => el.offsetHeight > 0);
  assert.ok(mapVisible, 'map container is visible');

  // Test 5: Desktop layout — form and map side by side
  const layout = await page.$eval('.propose-layout', el => getComputedStyle(el).gridTemplateColumns);
  assert.ok(layout.includes('minmax') || layout.includes('1fr'), 'desktop layout uses grid');
}

async function runMobileTests(page) {
  console.log('\n=== Mobile (390px) ===');

  // Test 6: Mobile layout — stacked
  await page.goto(`http://localhost:${PORT}/#/tools/propose-hash-region`);
  await page.waitForSelector('.propose-page', { timeout: 5000 });

  // Check that form fields are usable at mobile width
  const nameInput = await page.$('#propose-name');
  const nameRect = await nameInput.boundingBox();
  assert.ok(nameRect.width > 200, 'name input is wide enough at 390px');

  // Check map is visible
  const mapVisible = await page.$eval('#propose-map', el => el.offsetHeight > 0);
  assert.ok(mapVisible, 'map is visible on mobile');

  // Check no horizontal overflow
  const bodyWidth = await page.$eval('body', el => el.scrollWidth);
  const viewportWidth = await page.$eval('body', el => el.clientWidth);
  assert.ok(bodyWidth <= viewportWidth + 10, 'no horizontal overflow on mobile');
}

async function runProposalSubmissionTest(page) {
  console.log('\n=== Proposal Submission ===');

  await page.goto(`http://localhost:${PORT}/#/tools/propose-hash-region`);
  await page.waitForSelector('.propose-page', { timeout: 5000 });

  // Submit must be disabled before any preview
  var submitDisabledInitial = await page.$eval('#propose-submit', el => el.disabled);
  assert.strictEqual(submitDisabledInitial, true, 'submit is disabled before any preview');

  // Fill in the form
  await page.fill('#propose-name', '#test-proposal');
  await page.fill('#propose-note', 'A test proposal');
  await page.fill('#propose-paste', JSON.stringify({
    type: 'Polygon',
    coordinates: [[[0, 0], [0.02, 0], [0.02, 0.02], [0, 0.02], [0, 0]]],
  }));

  // Click Check proposal
  await page.click('#propose-review');
  await page.waitForSelector('#propose-status', { timeout: 5000 });
  var statusAfterReview = await page.$eval('#propose-status', el => el.textContent);
  assert.ok(statusAfterReview.includes('#test-proposal'), 'review shows the candidate name');
  assert.ok(statusAfterReview.includes('approval is pending'), 'review states approval is pending');

  // Submit must be enabled after a valid preview
  var submitDisabledAfterValid = await page.$eval('#propose-submit', el => el.disabled);
  assert.strictEqual(submitDisabledAfterValid, false, 'submit is enabled after a valid preview');

  // Edit a field to invalidate the preview
  await page.fill('#propose-name', '#test-proposal-edited');
  await page.waitForTimeout(100);

  // Submit must be disabled again after edit
  var submitDisabledAfterEdit = await page.$eval('#propose-submit', el => el.disabled);
  assert.strictEqual(submitDisabledAfterEdit, true, 'submit is disabled after an edit invalidates the preview');

  // Re-check to re-enable
  await page.click('#propose-review');
  await page.waitForSelector('#propose-status', { timeout: 5000 });
  var submitDisabledAfterRecheck = await page.$eval('#propose-submit', el => el.disabled);
  assert.strictEqual(submitDisabledAfterRecheck, false, 'submit is enabled after re-checking');

  // Click Submit proposal
  await page.click('#propose-submit');
  await page.waitForSelector('#propose-confirmation', { timeout: 5000 });
  var confirmation = await page.$eval('#propose-confirmation', el => el.textContent);
  assert.ok(confirmation.includes('approval is pending'), 'confirmation states approval is pending');

  // Verify the POST was made
  assert.ok(proposalPosts.length > 0, 'a proposal POST was dispatched');
  var post = proposalPosts[proposalPosts.length - 1];
  assert.strictEqual(post.name, '#test-proposal-edited', 'submitted name is normalized');
  assert.strictEqual(post.note, 'A test proposal', 'submitted note matches');
  assert.ok(post.geometry, 'submitted geometry is present');
  assert.ok(post.submissionKey, 'submission key is present');
}

async function runNoDuplicateFormTest(page) {
  console.log('\n=== No Duplicate Form ===');

  // Navigate to region-scope and verify the embedded form is gone
  await page.goto(`http://localhost:${PORT}/#/tools/region-scope`);
  await page.waitForSelector('.region-scope-page', { timeout: 5000 });

  // The old form should NOT exist
  const oldFormExists = await page.$('#region-proposal-form') !== null;
  assert.ok(!oldFormExists, 'region-scope does NOT carry the embedded proposal form');

  // The new link should exist
  const linkExists = await page.$('#region-proposal-link') !== null;
  assert.ok(linkExists, 'region-scope carries a link to the dedicated page');

  // Verify the link points to the correct route
  const linkHref = await page.$eval('#region-proposal-link', el => el.href);
  assert.ok(linkHref.includes('/#/tools/propose-hash-region'), 'link points to the dedicated page');
}

run().catch(err => {
  console.error('Test runner error:', err);
  process.exit(1);
});
