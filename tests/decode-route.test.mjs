import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/decode.js';

// Request guards only. The model call needs a key and the network, so it is
// exercised separately against the deployed function instead of here.
function mockRes() {
  const res = {statusCode: 200, headers: {}, body: null};
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (value) => { res.body = value; return res; };
  return res;
}

test('non-POST is refused and advertises POST', async () => {
  const res = mockRes();
  await handler({method: 'GET'}, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'POST');
});

test('missing, empty and non-string text are refused', async () => {
  for (const body of [{}, {text: ''}, {text: '   '}, {text: 42}, {text: null}]) {
    const res = mockRes();
    await handler({method: 'POST', body}, res);
    assert.equal(res.statusCode, 400);
  }
});

test('oversized text is refused rather than truncated', async () => {
  const res = mockRes();
  await handler({method: 'POST', body: {text: 'x'.repeat(100001)}}, res);
  assert.equal(res.statusCode, 413);
});

test('unparseable JSON body is refused', async () => {
  const res = mockRes();
  await handler({method: 'POST', body: '{not json'}, res);
  assert.equal(res.statusCode, 400);
});
