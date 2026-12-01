import test from 'node:test';
import assert from 'node:assert/strict';
import { KNOWLEDGE_EPOCH_POLICY_VERSION as version, checkKnowledgeEpoch as check } from '../experiments/knowledge-epoch-policy.ts';
const digest = c => c.repeat(64);
const expected = (change = {}) => ({version, ownerId:'recipient', projectId:'fresh-project', roomId:digest('a'), actorId:'recipient-user', installationId:'fresh-install', grantId:'fresh-grant', audienceId:'recipient-audience', selectionId:'selected-definition', releaseDigest:digest('b'), recordDigest:digest('c'), purpose:'derive', operation:'read', grantEpoch:'2', policyEpoch:'3', keyEpoch:'4', recordEpoch:'4', ...change});
const current = (use, change = {}) => ({use:structuredClone(use),state:'current',membership:'active',correction:'current',expiresAt:'200',historyReadEpochs:[],...change});
const checkNow = (use, obs) => check(use,obs,'100');

test('exact current read and write allow only the knowledge effect', () => {
  for (const operation of ['read','write']) {const use=expected({operation});assert.equal(checkNow(use,current(use)),'allow');}
});
test('no donor or different selection/recipient/purpose substitution', () => {
  const use=expected();
  for (const field of ['ownerId','projectId','actorId','installationId','grantId','audienceId','selectionId','purpose','operation','roomId','releaseDigest','recordDigest']) {
    const replacement = field.endsWith('Digest') || field==='roomId'?digest('d'):field==='purpose'?'review':field==='operation'?'write':'donor';
    assert.equal(checkNow(use,current(expected({[field]:replacement}))),'deny',field);
  }
});
test('stale grant, policy and current key epoch deny even valid-looking old record', () => {
  const use=expected();
  for (const field of ['grantEpoch','policyEpoch','keyEpoch','recordEpoch']) assert.equal(checkNow(use,current(expected({[field]:'1'}))),'deny',field);
});
test('old key access requires explicit current history; no historical writes or future records', () => {
  const past=expected({recordEpoch:'1'});
  assert.equal(checkNow(past,current(past)),'deny');
  assert.equal(checkNow(past,current(past,{historyReadEpochs:['1']})),'allow');
  const write=expected({recordEpoch:'1',operation:'write'});
  assert.equal(checkNow(write,current(write,{historyReadEpochs:['1']})),'deny');
  const future=expected({recordEpoch:'5'});
  assert.equal(checkNow(future,current(future)),'deny');
});
test('removal, revocation and unknown authority deny retained and current knowledge', () => {
  for(const recordEpoch of ['1','4']) {
    const use=expected({recordEpoch});
    for(const change of [{state:'revoked'},{state:'unknown'},{membership:'removed'},{expiresAt:'100'},{expiresAt:'99'}]) assert.equal(checkNow(use,current(use,{historyReadEpochs:['1'],...change})),'deny');
  }
});
test('rejoin requires fresh authority and explicit history; historical receipt stays intact', () => {
  const before=expected({recordEpoch:'1'}), prior=Object.freeze(current(before,{historyReadEpochs:['1']}));
  const receipt=JSON.stringify(prior);
  const rejoin=expected({grantId:'rejoin-grant',grantEpoch:'3',policyEpoch:'4',keyEpoch:'5',recordEpoch:'1'});
  assert.equal(checkNow(before,current(rejoin)),'deny');
  assert.equal(checkNow(rejoin,current(rejoin)),'deny');
  assert.equal(checkNow(rejoin,current(rejoin,{historyReadEpochs:['1']})),'allow');
  assert.equal(JSON.stringify(prior),receipt);
});
test('correction and unresolved lineage deny future reuse, including explicit history', () => {
  const use=expected({recordEpoch:'1'});
  for(const correction of ['blocked','unknown']) assert.equal(checkNow(use,current(use,{correction,historyReadEpochs:['1']})),'deny');
});
test('malformed inputs, unsupported versions, epochs and history fail closed', () => {
  for (const change of [{version:'v0'},{policyEpoch:'01'},{keyEpoch:'0'},{grantEpoch:'18446744073709551616'},{grantEpoch:2},{sourceCredentials:'never copy'}]) {
    const use=expected(change);assert.equal(checkNow(use,current(use)),'deny');
  }
  const use=expected();
  for (const historyReadEpochs of [['2','1'],['1','1'],['4'],['5'],[null],Array(65).fill('1'),Array(1)]) assert.equal(checkNow(use,current(use,{historyReadEpochs})),'deny');
  for(const time of [null,'-1',100,'0100','18446744073709551616']) assert.equal(check(use,current(use),time),'deny');
  assert.equal(checkNow(use,null),'deny');
});
test('u64 epochs remain exact beyond JS safe integer',()=>{
  const use=expected({keyEpoch:'9007199254740994',recordEpoch:'9007199254740993'});
  assert.equal(checkNow(use,current(use,{historyReadEpochs:['9007199254740993']})),'allow');
  assert.equal(checkNow(use,current(use,{historyReadEpochs:['9007199254740992']})),'deny');
});
