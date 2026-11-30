/**
 * Dynamic-modeling state and stream regression tests; no browser is launched.
 * Run from any directory: node --test tests/test_dynamic_modeling.mjs
 * Python fixtures and compile responses come from the production engine.
 * The minimal DOM stores generated HTML only: this is not visual/browser QA.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = process.env.PYTHON || 'python3';
const clone = value => JSON.parse(JSON.stringify(value));
const pythonProgram = `
import json, sys
import engine
request = json.load(sys.stdin)
operation = request['operation']
if operation == 'fixtures':
    scenarios = engine.SCENARIOS
    output = {'case': engine.CASE, 'scenarios': scenarios,
              'schema': json.loads((engine.ROOT / 'data/model-spec.schema.json').read_text(encoding='utf-8')),
              'compiled': [engine.compile_spec(engine.analyze(item['prompt'])) for item in scenarios]}
elif operation == 'compile':
    output = engine.compile_spec(request['spec'])
elif operation == 'analyze':
    output = engine.analyze(request['prompt'])
elif operation == 'stream':
    body = request['body']
    spec = (body['spec'] if 'spec' in body else
            engine.revise_spec(body['base_spec'], body['prompt']) if 'base_spec' in body else
            engine.analyze(body['prompt']))
    output = engine.compile_spec(spec)
else:
    raise ValueError('Unknown fixture operation')
print(json.dumps(output, ensure_ascii=False, allow_nan=False))
`;

function engine(request) {
  const result = spawnSync(python, ['-c', pythonProgram], {
    cwd: root, input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || 'Python fixture generator failed');
  return JSON.parse(result.stdout);
}

const fixtures = engine({operation: 'fixtures'});
const sourceNames = [...fs.readFileSync(path.join(root, 'index.html'), 'utf8').matchAll(/<script\s+src="([^"]+)"\s*>/g)].map(match => match[1]);
const sources = Object.fromEntries(sourceNames.map(name => [name, fs.readFileSync(path.join(root, name), 'utf8')]));
const localJSON = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const encoder = new TextEncoder();

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

function eventsFor(compiled) {
  return [
    {type: 'started', data: {source: 'local-rules'}},
    {type: 'analysis', data: clone(compiled.spec)},
    {type: 'compiled', data: clone(compiled)},
    {type: 'complete', data: {spec_hash: compiled.spec_hash}, elapsed_ms: 8}
  ];
}

function streamResponse(events, sizes = [31, 257, 7, 1024]) {
  const bytes = encoder.encode(events.map(item => JSON.stringify(item)).join('\n') + '\n');
  let offset = 0, index = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      const next = Math.min(bytes.length, offset + sizes[index++ % sizes.length]);
      controller.enqueue(bytes.slice(offset, next));
      offset = next;
    }
  }), {headers: {'Content-Type': 'application/x-ndjson'}});
}

function delayedResponse() {
  let streamController;
  const reading = deferred();
  const response = new Response(new ReadableStream({start(controller) { streamController = controller; }}));
  const getReader = response.body.getReader.bind(response.body);
  response.body.getReader = () => {
    const reader = getReader(), read = reader.read.bind(reader);
    reader.read = (...args) => { reading.resolve(); return read(...args); };
    return reader;
  };
  return {
    response, reading: reading.promise,
    send(events, close = true) {
      for (const event of events) streamController.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      if (close) streamController.close();
    }
  };
}

function harness() {
  const nodes = new Map(), listeners = new Map(), storage = new Map();
  const records = {fetch: [], compile: [], toasts: [], render: [], initCalls: 0};
  let scope;
  function element(id = '') {
    return {
      id, innerHTML: '', textContent: '', value: '', dataset: {}, disabled: false,
      scrollTop: 0, scrollHeight: 400, selectionStart: 0, selectionEnd: 0,
      classList: {add() {}, remove() {}, toggle() {}},
      style: {setProperty() {}, removeProperty() {}},
      addEventListener() {}, setAttribute() {}, querySelectorAll() { return []; },
      querySelector() { return null; }, matches() { return false; },
      focus() { document.activeElement = this; },
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      scrollIntoView() {}, showModal() {}, close() {}, click() {}
    };
  }
  for (const id of ['nav', 'breadcrumb-page', 'page-title', 'taskbar', 'steps', 'view', 'footer-context', 'settings-shortcut', 'toast', 'dialog', 'dialog-content', 'file-input', 'dm-model-body', 'dm-messages']) nodes.set(id, element(id));
  const document = {
    activeElement: null,
    documentElement: element('html'),
    body: element('body'),
    getElementById(id) { return nodes.get(id) || null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    createElement: element,
    addEventListener(type, handler) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(handler); }
  };
  const control = {streamFactory: null, compileGate: null, proxyResponse: null};
  const fetchMock = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    records.fetch.push({url: String(url), body, signal: options.signal});
    if (String(url) === '/api/session') return Response.json({token: 'isolated-test-session'});
    if (String(url) === '/api/model/stream') {
      if (control.streamFactory) return control.streamFactory(body, options);
      return streamResponse(eventsFor(engine({operation: 'stream', body})));
    }
    if (String(url) === '/api/compile') {
      records.compile.push(clone(body.spec));
      if (control.compileGate) await control.compileGate.promise;
      return Response.json(engine({operation: 'compile', spec: body.spec}));
    }
    if (String(url) === '/api/analyze') return Response.json(engine({operation: 'analyze', prompt: body.prompt}));
    if (String(url) === '/api/proxy' && control.proxyResponse) return Response.json(control.proxyResponse);
    throw Error('Unexpected network path in isolated test: ' + url);
  };
  scope = vm.createContext({
    console, document,
    localStorage: {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key)},
    fetch: fetchMock, TextDecoder, TextEncoder, Uint8Array, AbortController, DOMException, Response, ReadableStream, URL, Blob,
    navigator: {},
    confirm: () => true,
    setTimeout(fn, delay) { const timer = setTimeout(fn, delay); timer.unref?.(); return timer; },
    clearTimeout,
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    matchMedia: () => ({matches: true}), scrollTo() {}
  });
  scope.window = scope;
  for (const name of sourceNames) {
    if (name === 'actions.js') scope.PA.init = async () => { records.initCalls++; };
    vm.runInContext(sources[name], scope, {filename: name});
  }
  const P = scope.PA, s = P.state;
  P.case = clone(fixtures.case);
  P.schema = clone(fixtures.schema);
  P.scenarios = clone(fixtures.scenarios);
  P.layout = localJSON('data/topology905.json');
  P.geo = localJSON('assets/geography/dali-reference.geojson');
  P.features = localJSON('data/features.json');
  P.entities = Object.fromEntries([...P.case.buses, ...P.case.generators, ...P.case.branches].map(item => [item.id, item]));
  P.busIndex = Object.fromEntries(P.case.buses.map((item, i) => [item.id, i]));
  P.genIndex = Object.fromEntries(P.case.generators.map((item, i) => [item.id, i]));
  P.branchIndex = Object.fromEntries(P.case.branches.map((item, i) => [item.id, i]));
  P.toast = message => records.toasts.push(String(message));
  const render = P.render;
  P.render = () => { render(); records.render.push({status: P.dynamic.state().status, stage: P.dynamic.state().stage, visible: P.dynamic.state().visible}); };
  s.page = 'model'; s.tabs.model = 'studio'; s.prompt = fixtures.scenarios[0].prompt;
  P.render();
  return {P, s, nodes, listeners, records, control, scope};
}

function persistedState(s) {
  const keys = ['draft', 'compiled', 'active', 'versions', 'revision', 'confirmed', 'reviews', 'report', 'build', 'externalReports', 'risk', 'rewardReceipt', 'result'];
  return JSON.stringify(Object.fromEntries(keys.map(key => [key, s[key]])));
}

function seedApplied(env, fixture = fixtures.compiled[0], resultOrigin = 'computed') {
  const spec = clone(fixture.spec);
  spec.conditions.forEach(condition => { condition.confirmed = true; });
  const compiled = engine({operation: 'compile', spec});
  env.P.acceptDraft(compiled.spec, 'test baseline');
  env.P.saveVersion(compiled, 'test baseline');
  env.s.confirmed = true;
  env.s.reviews = Object.fromEntries(compiled.formulas.map(formula => [formula.id, 'accept']));
  env.s.report = {spec_hash: compiled.spec_hash, counts: {block: 0}};
  env.s.build = {status: 'built'};
  env.s.externalReports = [{spec_hash: compiled.spec_hash}];
  env.s.risk = {level: '低'};
  env.s.rewardReceipt = {accepted: true};
  env.s.result = {origin: resultOrigin, periods: []};
  return compiled;
}

function confirmAll(env) { env.P.actions['dm-confirm-all'](); }

async function generateReady(env, prompt = fixtures.scenarios[0].prompt) {
  await env.P.dynamic.generate({prompt});
  assert.equal(env.P.dynamic.state().status, 'ready', env.P.dynamic.state().error);
}

test('shipped script order initializes actions before the dynamic workbench and retains legacy views', () => {
  assert.deepEqual(sourceNames, ['state.js', 'graphics.js', 'views.js', 'actions.js', 'dynamic-modeling.js']);
  const env = harness(), {P, s} = env;
  assert.equal(env.records.initCalls, 1);
  assert.equal(s.tabs.model, 'studio');
  assert.match(P.views.model(), /动态建模工作台/);
  assert.equal(typeof P.actions['compile-model'], 'function');
  assert.equal(typeof P.actions['dm-apply'], 'function');
  seedApplied(env);
  for (const [tab, expected] of [['model', 'id="base-model"'], ['versions', '模型版本'], ['decomposition', '聚合与分解'], ['cmdp', 'CMDP']]) {
    s.tabs.model = tab;
    assert.ok(P.views.model().includes(expected), tab + ' legacy view remains available');
  }
});

test('real local generation reveals model sections while leaving the applied state untouched', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env);
  const before = persistedState(s);
  await generateReady(env, fixtures.scenarios[2].prompt);
  const d = P.dynamic.state();
  assert.equal(persistedState(s), before);
  assert.equal(d.compiled.spec_hash, fixtures.compiled[2].spec_hash);
  assert.equal(d.candidate.level, 'L3');
  assert.ok(d.compiled.code.includes('build_model'));
  assert.ok([2, 3, 4, 5].every(value => env.records.render.some(item => item.visible === value)));
  assert.equal(s.busy, false);
  assert.ok(P.dynamic.currentCandidate());
  P.dynamic.discard();
  assert.equal(P.dynamic.state().candidate, null);
  assert.equal(P.dynamic.state().status, 'idle');
  assert.equal(persistedState(s), before);
});

test('apply requires reviewed conditions, recompiles their hash, inherits the parent, and is idempotent', async () => {
  const env = harness(), {P, s} = env;
  const old = seedApplied(env), oldVersion = clone(s.versions[0]);
  await generateReady(env, fixtures.scenarios[2].prompt);
  const candidateHash = P.dynamic.state().compiled.spec_hash;
  await P.dynamic.apply();
  assert.equal(s.versions.length, 1);
  assert.match(env.records.toasts.at(-1), /勾选/);
  confirmAll(env);
  const first = P.dynamic.apply(), second = P.dynamic.apply();
  await Promise.all([first, second]);
  await P.dynamic.apply();
  assert.equal(env.records.compile.length, 1, 'one final compile despite duplicate clicks');
  assert.equal(s.versions.length, 2);
  assert.equal(s.active, 'V2');
  assert.equal(s.versions[1].parent, 'V1');
  assert.equal(JSON.stringify(s.versions[0]), JSON.stringify(oldVersion));
  assert.equal(JSON.stringify(s.draft), JSON.stringify(s.compiled.spec));
  assert.equal(s.compiled.spec_hash, engine({operation: 'compile', spec: s.draft}).spec_hash);
  assert.notEqual(s.compiled.spec_hash, candidateHash, 'confirmation changes are included in the final hash');
  assert.notEqual(s.compiled.spec_hash, old.spec_hash);
  assert.ok(P.confirmedConditions());
  assert.equal(s.confirmed, false);
  for (const key of ['report', 'build', 'risk', 'rewardReceipt', 'result']) assert.equal(s[key], null, key + ' invalidated');
  assert.equal(Object.keys(s.reviews).length, 0);
  assert.equal(s.externalReports.length, 0);
  assert.equal(P.dynamic.state().status, 'applied');
  assert.equal(P.dynamic.state().intent, 'edit');
});

test('applied models remain subject to existing formula review and solve gates', async () => {
  const env = harness(), {P, s} = env;
  await generateReady(env); confirmAll(env); await P.dynamic.apply();
  assert.throws(() => P.actions['confirm-version'](), /确认全部方程/);
  await assert.rejects(P.actions.solve(), /确认当前数学模型/);
  P.actions['approve-all']();
  P.actions['confirm-version']();
  assert.equal(s.confirmed, true);
  await assert.rejects(P.actions.solve(), /分层检查/);
  s.report = {spec_hash: 'old-version', counts: {block: 0}};
  await assert.rejects(P.actions.solve(), /分层检查/);
  s.report = {spec_hash: s.compiled.spec_hash, counts: {block: 1}};
  await assert.rejects(P.actions.solve(), /阻断项/);
});

test('superseded conditions are excluded from review while all effective conditions remain required', async () => {
  const env = harness(), {P, s} = env;
  const spec = clone(fixtures.compiled[0].spec);
  spec.conditions[0].superseded_by = 'C-NEW';
  spec.conditions.push({id: 'C-NEW', text: '补充核对已明确的调度条件', objects: [], category: '补充', confirmed: false});
  await P.dynamic.generate({spec, prompt: spec.prompt});
  assert.equal(P.dynamic.state().status, 'ready');
  assert.equal(P.dynamic.effectiveConditions(P.dynamic.state().candidate).length, spec.conditions.length - 1);
  confirmAll(env); await P.dynamic.apply();
  assert.ok(P.confirmedConditions());
  assert.equal(s.draft.conditions[0].confirmed, false);
  assert.ok(s.draft.conditions.filter(item => !item.superseded_by).every(item => item.confirmed));
});

test('stale candidates cannot apply after a task or revision change', async () => {
  for (const change of ['revision', 'task']) {
    const env = harness(), {P, s} = env;
    seedApplied(env); await generateReady(env); confirmAll(env);
    if (change === 'revision') s.revision++;
    else s.task.id = 'OTHER-TASK';
    const before = persistedState(s);
    assert.equal(P.dynamic.currentCandidate(), false);
    await P.dynamic.apply();
    assert.equal(env.records.compile.length, 0);
    assert.equal(persistedState(s), before);
    assert.match(P.dynamic.view(), /草稿待更新/);
  }
});

test('revision changes during final application reject the late compile response', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env); await generateReady(env); confirmAll(env);
  env.control.compileGate = deferred();
  const pending = P.dynamic.apply();
  while (!env.records.compile.length) await Promise.resolve();
  s.revision++;
  const before = persistedState(s);
  env.control.compileGate.resolve(); await pending;
  assert.equal(persistedState(s), before);
  assert.equal(s.busy, false);
  assert.match(env.records.toasts.at(-1), /任务已更新/);
});

test('an applied preview becomes visibly stale after editing or selecting another model', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env); await generateReady(env, fixtures.scenarios[2].prompt); confirmAll(env); await P.dynamic.apply();
  assert.match(P.dynamic.view(), /已应用 V2/);
  P.chooseVersion('V1');
  const html = P.dynamic.view();
  assert.match(html, /模型已更新/);
  assert.match(html, /其他页面更新/);
  assert.ok(!html.includes('data-action="dm-review"'), 'stale preview does not offer review of the old model');
  assert.equal(s.active, 'V1');
});

test('stop rejects late stream events and does not overwrite a subsequent successful generation', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env);
  const before = persistedState(s), late = delayedResponse(), opened = deferred();
  env.control.streamFactory = () => { opened.resolve(); return late.response; };
  const oldRun = P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  await opened.promise;
  await late.reading;
  const generatingHTML = P.dynamic.view();
  assert.match(generatingHTML, /data-action="dm-stop" (?!disabled)/);
  const oldId = P.dynamic.state().runId;
  P.dynamic.stop();
  assert.ok(P.dynamic.state().runId > oldId);
  assert.equal(P.dynamic.state().status, 'paused');
  assert.equal(s.busy, false);
  assert.equal(persistedState(s), before);
  env.control.streamFactory = null;
  await generateReady(env, fixtures.scenarios[2].prompt);
  const hash = P.dynamic.state().compiled.spec_hash;
  late.send(eventsFor(fixtures.compiled[0]));
  await oldRun;
  assert.equal(P.dynamic.state().compiled.spec_hash, hash);
  assert.equal(P.dynamic.state().status, 'ready');
  assert.equal(persistedState(s), before);
});

test('reset creates a new run identity and late old completions cannot unlock or overwrite it', async () => {
  const env = harness(), {P, s} = env;
  const oldResponse = delayedResponse(), newResponse = delayedResponse(), oldOpened = deferred(), newOpened = deferred();
  env.control.streamFactory = () => { oldOpened.resolve(); return oldResponse.response; };
  const oldRun = P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  await oldOpened.promise;
  const previousState = P.dynamic.state();
  P.dynamic.reset();
  assert.notEqual(P.dynamic.state(), previousState);
  assert.equal(s.busy, false);
  env.control.streamFactory = () => { newOpened.resolve(); return newResponse.response; };
  const newRun = P.dynamic.generate({prompt: fixtures.scenarios[2].prompt});
  await newOpened.promise;
  oldResponse.send(eventsFor(fixtures.compiled[0])); await oldRun;
  assert.equal(s.busy, true, 'old finally must not unlock the new generation');
  assert.equal(P.dynamic.state().status, 'generating');
  newResponse.send(eventsFor(fixtures.compiled[2])); await newRun;
  assert.equal(P.dynamic.state().status, 'ready');
  assert.equal(P.dynamic.state().compiled.spec_hash, fixtures.compiled[2].spec_hash);
});

test('a revision change during generation produces an error without changing applied state', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env);
  const late = delayedResponse(), opened = deferred();
  env.control.streamFactory = () => { opened.resolve(); return late.response; };
  const pending = P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  await opened.promise;
  s.revision++;
  const before = persistedState(s);
  late.send(eventsFor(fixtures.compiled[0])); await pending;
  assert.equal(P.dynamic.state().status, 'error');
  assert.match(P.dynamic.state().error, /任务或模型已更新/);
  assert.equal(persistedState(s), before);
});

test('new-task and workspace restore clear ephemeral candidates while preserving the saved schema', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env); const work = clone(P.saveWork());
  await generateReady(env);
  P.restoreWork(work);
  assert.equal(P.dynamic.state().candidate, null);
  assert.equal(P.dynamic.state().status, 'idle');
  assert.equal(s.compiled, null);
  assert.equal(s.versions.length, 1);
  assert.equal(s.tabs.model, 'studio');
  await generateReady(env);
  const task = s.task.id;
  P.actions['new-task']();
  assert.notEqual(s.task.id, task);
  assert.equal(s.page, 'model');
  assert.equal(s.tabs.model, 'studio');
  assert.equal(P.dynamic.state().candidate, null);
  assert.equal(s.versions.length, 0);
});

test('missing provider configuration never sends an API request or falls back silently', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env); const before = persistedState(s);
  P.dynamic.state().mode = 'api';
  await P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  assert.equal(env.records.fetch.length, 0);
  assert.equal(P.dynamic.state().status, 'error');
  assert.match(P.dynamic.state().error, /尚未配置/);
  assert.equal(persistedState(s), before);
});

test('malformed analysis and remote API structures fail safely without applying data', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env); const before = persistedState(s);
  env.control.streamFactory = () => streamResponse([{type: 'analysis', data: {case_id: 'WRONG'}}, {type: 'complete', data: {}}]);
  await P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  assert.equal(P.dynamic.state().status, 'error');
  assert.match(P.dynamic.state().error, /结构不完整/);
  assert.equal(persistedState(s), before);
  P.dynamic.state().mode = 'api';
  P.config.primary = {...P.config.primary, baseUrl: 'https://example.invalid/v1', model: 'isolated-test'};
  env.control.proxyResponse = {choices: [{message: {content: JSON.stringify({schema_version: '2.0', case_id: 'WRONG'})}}]};
  await P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
  assert.equal(P.dynamic.state().status, 'error');
  assert.match(P.dynamic.state().error, /不符合/);
  assert.equal(persistedState(s), before);
});

test('L2 and L4 unresolved values remain explicit instead of receiving invented defaults', async () => {
  for (const index of [1, 3]) {
    const env = harness(), {P} = env;
    await generateReady(env, fixtures.scenarios[index].prompt);
    const spec = P.dynamic.state().candidate;
    assert.ok(spec.delta_pi.some(item => item.operation === 'direction' && item.value === null));
    assert.ok(spec.missing_information.length > 0);
    assert.match(P.dynamic.view(), /需要补充的信息/);
  }
});

test('natural-language edits carry the actual base model and create a child version', async () => {
  const env = harness(), {P, s} = env;
  seedApplied(env, fixtures.compiled[2]);
  P.dynamic.state().intent = 'edit';
  await generateReady(env, '将母线B3的有功负荷提高15%；每个时段最多开断2条支路。');
  const request = env.records.fetch.find(item => item.url === '/api/model/stream');
  assert.equal(request.body.base_spec.R.periods, fixtures.compiled[2].spec.R.periods);
  assert.ok(request.body.base_spec.s.types.includes('OTS'));
  assert.ok(P.dynamic.state().candidate.s.constraints.some(item => item.kind === 'max_open' && item.value === 2));
  assert.ok(P.dynamic.state().candidate.s.constraints.some(item => item.kind === 'switch_budget' && item.value === 4));
  confirmAll(env); await P.dynamic.apply();
  assert.equal(s.versions[1].parent, 'V1');
  assert.match(s.versions[1].reason, /自然语言修改/);
});

test('model, message, formula, attribute and code content is HTML-escaped', async () => {
  const env = harness(), {P} = env;
  await generateReady(env);
  const d = P.dynamic.state(), attack = '"><img src=x onerror="alert(1)"><script>bad()</script>';
  d.messages.push({role: 'assistant', text: attack});
  d.candidate.conditions[0].text = attack;
  d.compiled.formulas[0].name = attack;
  d.compiled.formulas[0].expression = attack;
  let html = P.dynamic.view();
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>bad'));
  assert.ok(html.includes('&lt;img src=x'));
  assert.ok(html.includes('&quot;'));
  d.tab = 'code'; d.compiled.code = '</code><img src=x onerror="alert(1)">';
  html = P.dynamic.view();
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;/code&gt;'));
});

test('NDJSON decoding survives byte-split Chinese/emoji and an unterminated final line', async () => {
  const {P} = harness(), received = [], signal = new AbortController().signal;
  const values = [{type: 'analysis', data: {text: '调度需求：电网⚡正常，变量θᵢ'}}, {type: 'complete', data: {spec_hash: 'verified'}}];
  const bytes = encoder.encode(values.map(value => JSON.stringify(value)).join('\n'));
  const response = new Response(new ReadableStream({start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); }}));
  await P.dynamic.readStream(response, event => received.push(event), signal);
  assert.deepEqual(clone(received), values);
  assert.equal(response.body.locked, false);
});

test('NDJSON rejects disconnects, malformed JSON, error events, wrong HTTP status and oversized responses', async () => {
  const {P} = harness(), signal = new AbortController().signal;
  await assert.rejects(P.dynamic.readStream(streamResponse([{type: 'started'}]), () => {}, signal), /提前结束/);
  await assert.rejects(P.dynamic.readStream(new Response('not-json\n'), () => {}, signal), /事件格式/);
  await assert.rejects(P.dynamic.readStream(streamResponse([{type: 'error', data: {message: '真实编译失败'}}]), () => {}, signal), /真实编译失败/);
  await assert.rejects(P.dynamic.readStream(Response.json({error: '会话失效'}, {status: 403}), () => {}, signal), /会话失效/);
  await assert.rejects(P.dynamic.readStream(new Response(new Uint8Array(8000001)), () => {}, signal), /响应过大/);
});

test('an early disconnect or mismatched completion hash does not leave an applicable candidate', async () => {
  for (const mode of ['disconnect', 'hash']) {
    const env = harness(), {P, s} = env;
    seedApplied(env); const before = persistedState(s);
    const events = eventsFor(fixtures.compiled[0]);
    if (mode === 'disconnect') events.pop();
    else events.at(-1).data.spec_hash = 'another-version';
    env.control.streamFactory = () => streamResponse(events);
    await P.dynamic.generate({prompt: fixtures.scenarios[0].prompt});
    assert.equal(P.dynamic.state().status, 'error');
    assert.equal(P.dynamic.state().compiled, null);
    assert.equal(persistedState(s), before);
    await P.dynamic.apply();
    assert.equal(s.versions.length, 1);
  }
});

