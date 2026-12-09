const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { tutorialPcmWorkletSource } = require("../../src/utils/tutorialPcmWorklet.ts");

test("worklet posts its exact partial PCM block before flush ack, then rejects further samples", () => {
  const posted = [];
  let Processor;
  vm.runInNewContext(tutorialPcmWorkletSource, {
    currentTime: 0,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (message) => posted.push(message) };
      }
    },
    registerProcessor: (_name, implementation) => (Processor = implementation),
    Int16Array,
  });
  const processor = new Processor();
  processor.process([[new Float32Array(4800).fill(0.5)]]);
  processor.process([[new Float32Array(64).fill(-0.5)]]);
  assert.equal(posted.length, 1);
  processor.port.onmessage({ data: { type: "stop" } });
  assert.equal(posted.length, 3);
  assert.equal(posted[0].pcm.byteLength, 9600);
  assert.equal(posted[1].pcm.byteLength, 128);
  assert.equal(new Int16Array(posted[1].pcm)[0], -16384);
  assert.equal(posted[2].type, "flushed");
  assert.equal(processor.process([[new Float32Array(128)]]), false);
  processor.port.onmessage({ data: { type: "stop" } });
  assert.equal(posted.length, 4, "duplicate stop only re-acks; no duplicate PCM");
});
