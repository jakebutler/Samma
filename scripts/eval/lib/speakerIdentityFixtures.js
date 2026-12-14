// Synthetic household and shared-room voices for the identity-threshold
// harness. These are embedding-shaped vectors, not audio: tone fixtures cannot
// stand in for a speaker model, and real household recordings stay off the
// repo (see docs/eval-harness.md). The geometry is the hazard #83 exists for:
// Dad and Brother are close, a room blend sits between them, and a guest above
// the invite cap still looks like a strong voice.

function unit(values) {
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}

function cosine(a, b) {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  if (aa === 0 || bb === 0) return 0;
  return dot / Math.sqrt(aa * bb);
}

const HOUSEHOLD = {
  id: "household",
  description: "Mom, Dad and Brother on one invite, plus a guest above the cap.",
  prototypes: {
    mom: unit([0, 1, 0, 0]),
    dad: unit([1, 0.15, 0, 0]),
    brother: unit([0.97, 0.22, 0.04, 0]),
    guest: unit([0, 0, 1, 0]),
  },
  samples: [
    { id: "dad-a", person: "dad", vector: unit([1, 0.16, 0.01, 0]) },
    { id: "dad-b", person: "dad", vector: unit([0.99, 0.14, 0.02, 0]) },
    { id: "brother-a", person: "brother", vector: unit([0.96, 0.24, 0.05, 0]) },
    { id: "mom-a", person: "mom", vector: unit([0.02, 1, 0.01, 0]) },
    { id: "guest-a", person: "guest", vector: unit([0.01, 0, 1, 0.02]), overCap: true },
  ],
};

const SHARED_ROOM = {
  id: "shared-room",
  description: "Four seat voices and a far-field blend that is not a person.",
  prototypes: {
    alex: unit([1, 0, 0, 0]),
    blair: unit([0, 1, 0, 0]),
    casey: unit([0, 0, 1, 0]),
    drew: unit([0, 0, 0, 1]),
  },
  // Between Alex and Blair. A room microphone, not someone to confirm.
  blend: { id: "room-blend", person: null, vector: unit([0.72, 0.69, 0.04, 0.02]) },
  samples: [
    { id: "alex-a", person: "alex", vector: unit([1, 0.04, 0.01, 0]) },
    { id: "blair-a", person: "blair", vector: unit([0.03, 1, 0.02, 0]) },
    { id: "casey-a", person: "casey", vector: unit([0.02, 0.01, 1, 0.03]) },
    { id: "drew-a", person: "drew", vector: unit([0.01, 0.02, 0.04, 1]) },
  ],
};

function nearestPrototype(sample, prototypes) {
  let bestPerson = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  let second = Number.NEGATIVE_INFINITY;
  for (const [person, vector] of Object.entries(prototypes)) {
    const score = cosine(sample.vector, vector);
    if (score > bestScore) {
      second = bestScore;
      bestScore = score;
      bestPerson = person;
    } else if (score > second) {
      second = score;
    }
  }
  return {
    person: bestPerson,
    score: bestScore,
    lead: bestScore - (Number.isFinite(second) ? second : 0),
    samePerson: bestPerson === sample.person,
  };
}

module.exports = {
  HOUSEHOLD,
  SHARED_ROOM,
  cosine,
  nearestPrototype,
};
