module.exports = {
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
