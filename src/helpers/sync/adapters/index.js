module.exports = {
  attachment: require("./attachment"),
  folder: {
    ...require("./folder"),
    table: "folders",
    column: "client_folder_id",
    plural: "folders",
  },
  note: { ...require("./note"), table: "notes", column: "client_note_id", plural: "notes" },
  ...require("./account"),
  ...require("./chat"),
};
