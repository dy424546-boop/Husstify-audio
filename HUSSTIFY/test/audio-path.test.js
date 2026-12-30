#!/usr/bin/env node
/**
 * Regression guard for the audio capture path in index.html.
 *
 * Context: an earlier revision bound the local file player to a
 * MediaElementAudioSourceNode unconditionally. Binding a media element to a Web
 * Audio graph removes it from the speaker path permanently, so when the graph
 * was suspended (autoplay policy, iframe embed, device reset) the file went
 * silent — including its own play button — and listeners received an empty
 * destination stream. These checks make that class of bug fail loudly.
 *
 * Run: node test/audio-path.test.js
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}
const assert = (cond, message) => { if (!cond) throw new Error(message); };

// The file branch of acquireAudioStream, isolated for inspection.
const fileBranchStart = html.indexOf("if (source === 'file') {");
const fileBranchEnd = html.indexOf('// Microphone only', fileBranchStart);
const fileBranch = html.slice(fileBranchStart, fileBranchEnd);

check('the file branch exists in acquireAudioStream', () => {
  assert(fileBranchStart !== -1 && fileBranchEnd > fileBranchStart, 'file branch not found');
  assert(fileBranch.includes('return captureDestination.stream'), 'file branch does not return the mix stream');
});

check('captureStream() is preferred over binding the element', () => {
  const captureIdx = fileBranch.indexOf('pickFileCaptureStrategy');
  const bindIdx = fileBranch.indexOf('createMediaElementSource');
  assert(captureIdx !== -1, 'captureStream strategy is not consulted');
  assert(bindIdx !== -1, 'fallback binding is missing entirely');
  assert(captureIdx < bindIdx, 'the element is bound to the graph before captureStream is tried');
});

check('the element is only bound when it has no speaker output of its own', () => {
  assert(
    fileBranch.includes('if (!mediaCaptured)'),
    'the mediaElementSource fallback is not guarded by the captureStream attempt'
  );
  assert(
    fileBranch.includes('if (fileAudioSourceNode)'),
    'the already-bound case is not handled before replaying'
  );
});

check('an already-bound element forces monitoring back on', () => {
  const boundIdx = fileBranch.indexOf('if (fileAudioSourceNode)');
  const earlyReturn = fileBranch.indexOf('return captureDestination.stream', boundIdx);
  const snippet = fileBranch.slice(boundIdx, earlyReturn);
  assert(earlyReturn > boundIdx, 'bound-element branch does not return early');
  assert(
    /setMonitorLevel\(true\)/.test(snippet),
    'a bound element is not re-monitored — it would be permanently silent'
  );
});

check('a suspended AudioContext raises instead of streaming silence', () => {
  assert(html.includes('AudioBlockedError'), 'no AudioBlockedError: resume failures are still swallowed');
  assert(
    !html.includes('/* handled by the caller via stream silence */'),
    'the old silent-failure comment is back'
  );
  const resumeStart = html.indexOf('async function resumeCaptureGraph');
  const resumeEnd = html.indexOf('function pickFileCaptureStrategy', resumeStart);
  const resume = html.slice(resumeStart, resumeEnd);
  assert(/ctx\.state !== 'running'/.test(resume), 'resumeCaptureGraph does not verify the running state');
  assert(/throw blocked/.test(resume), 'resumeCaptureGraph does not throw when blocked');
});

check('the AudioContext has a sample-rate fallback', () => {
  const graphStart = html.indexOf('function ensureCaptureGraph');
  const graphEnd = html.indexOf('async function resumeCaptureGraph', graphStart);
  const graph = html.slice(graphStart, graphEnd);
  assert(/sampleRate: 48000/.test(graph), 'expected a preferred 48 kHz context');
  assert(/catch\s*\{\s*captureAudioContext = new AudioCtx\(\)/.test(graph), 'missing the plain-constructor fallback');
});

check('a suspended graph is reported to the user', () => {
  assert(html.includes("addEventListener('statechange'"), 'no statechange listener on the capture graph');
});

check('embedded frames get an explicit warning', () => {
  assert(html.includes('window.self !== window.top'), 'no iframe detection');
  assert(/Open Husstify in its own tab/.test(html), 'no guidance for framed sessions');
});

// Behavioural check on the extracted strategy helper.
check('pickFileCaptureStrategy picks the right path', () => {
  const start = html.indexOf('function pickFileCaptureStrategy');
  const end = html.indexOf('function attachInput', start);
  assert(start !== -1 && end > start, 'helper not found');
  // eslint-disable-next-line no-new-func
  const pick = new Function(`${html.slice(start, end)}\nreturn pickFileCaptureStrategy;`)();

  assert(pick(null) === 'none', 'null element should map to none');
  assert(pick({ captureStream: () => ({}) }) === 'captureStream', 'standard captureStream not detected');
  assert(pick({ mozCaptureStream: () => ({}) }) === 'captureStream', 'Firefox mozCaptureStream not detected');
  assert(pick({}) === 'mediaElementSource', 'element without captureStream should fall back');
  assert(pick({ captureStream: 'not a function' }) === 'mediaElementSource', 'non-function property must not be trusted');
});

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
