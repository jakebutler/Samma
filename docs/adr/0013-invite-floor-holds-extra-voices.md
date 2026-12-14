# Invite contacts are a floor; extra voices are held

Invite contacts set a floor on how many voices to expect. Voices above that cap are held, not folded into someone already on the invite. The budget that enforces the hold lands in #78.

Until the household and shared-room harness records measured scores (`src/helpers/speakerIdentityThresholds.js`, #83), that budget holds every voice above the floor. Sweep and same-contact confirm stay offer-only in that conservative mode.
