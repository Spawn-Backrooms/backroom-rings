// Run one data size per fresh Node process to keep the process high-water RSS attributable.
import { performance } from 'node:perf_hooks';
import { openKnowledgeDelivery, sealKnowledgeDelivery } from '../client/knowledge-release-delivery.js';
import { workflowDeliveryFixture } from './fixtures/knowledge-delivery.js';

const filler = Number(process.argv[2] ?? '0');
if (!Number.isSafeInteger(filler) || filler < 0 || filler > 2 * 1024 * 1024) throw Error('invalid fixture size');
const f = await workflowDeliveryFixture(filler);
const seal = [], open = [];
let ciphertextBytes = 0, packetBytes = 0;
const cpuBefore = process.cpuUsage();
for (let sample = 0; sample < 7; sample++) {
  const start = performance.now();
  const packet = await sealKnowledgeDelivery(f);
  const sealed = performance.now();
  const result = await openKnowledgeDelivery({ ...f, packet });
  const opened = performance.now();
  if (result.objects[0]!.sizeBytes !== f.objects[0]!.bytes.length) throw Error('invalid opened size');
  seal.push(sealed - start);
  open.push(opened - sealed);
  ciphertextBytes = Buffer.byteLength(packet.ciphertext, 'base64');
  packetBytes = Buffer.byteLength(JSON.stringify(packet));
}
const cpu = process.cpuUsage(cpuBefore);
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
console.log(JSON.stringify({ samples: seal.length, node: process.version, objectBytes: f.objects[0]!.bytes.length, ciphertextBytes,
  packetBytes, medianSealMs: median(seal), medianOpenMs: median(open), meanCombinedCpuMs: (cpu.user + cpu.system) / 1000 / seal.length,
  processMaxRssKiB: process.resourceUsage().maxRSS }));
