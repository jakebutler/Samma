// Main process only. Each key belongs to one setup intent or device binding.
function createSecretStore(db, crypto = require("../../secretCrypto")) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS sync_secrets (name TEXT PRIMARY KEY, ciphertext BLOB NOT NULL)"
  );
  return function secret(name) {
    return {
      get() {
        const row = db.prepare("SELECT ciphertext FROM sync_secrets WHERE name=?").get(name);
        return row ? crypto.decrypt(row.ciphertext).value : null;
      },
      set(value) {
        db.prepare("INSERT OR REPLACE INTO sync_secrets(name,ciphertext) VALUES (?,?)").run(
          name,
          crypto.encrypt(value)
        );
      },
      forget() {
        db.prepare("DELETE FROM sync_secrets WHERE name=?").run(name);
      },
    };
  };
}

function createPatGrant(secret) {
  return { kind: "pat", getAccessToken: () => secret.get(), revoke: () => secret.forget() };
}

module.exports = { createSecretStore, createPatGrant };
