# People sync with the library; voice samples are opt-in

Person records (display name and invite-contact links) sync with the library. Voice samples stay on the device unless the user opts in, and that opt-in is off by default. Transcript format_version 2 keeps `personId`; embeddings and local profile ids stay stripped. People seeded from speaker profiles have no account id. They stay unattributed (`legacy_unattributed`) until the people sync adapter (#82). This build does not sync them, and format 1 still strips `personId`.
