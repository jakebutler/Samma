// Attachment manifests are journaled with their notes, never imported independently.
const importable = {
  folder: {
    ...require("./folder"),
    table: "folders",
    column: "client_folder_id",
    plural: "folders",
  },
  note: { ...require("./note"), table: "notes", column: "client_note_id", plural: "notes" },
  transcript_edition: require("./transcriptEdition"),
  ...require("./account"),
  ...require("./chat"),
};
const adapters = {
  ...importable,
  attachment: require("./attachment"),
  person: require("./person"),
  voice_sample: require("./voiceSample"),
};
module.exports = { adapters, importable };
