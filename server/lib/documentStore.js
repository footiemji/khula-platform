// Stores uploaded KYC documents encrypted at rest, one record per
// (application reference, filename). The actual storage location is
// delegated to db.js, which picks Postgres or local disk the same way it
// already does for application records — so documents live wherever
// applications.json/applications already live, and get the same
// persistence guarantees. This file used to write straight to local disk
// unconditionally, which is why a customer's documents disappeared on a
// production redeploy even though their application record (already in
// Postgres) survived: Render's local disk is wiped on every redeploy,
// Postgres isn't. Nothing outside this file should touch storage directly.

const { v4: uuidv4 } = require('uuid');
const db = require('./db');
const { encryptBuffer, decryptBuffer } = require('./fileEncryption');

async function saveDocument(reference, buffer) {
  const id = uuidv4();
  const filename = `${id}.enc`;
  await db.saveBlob(reference, filename, encryptBuffer(buffer));
  return { id, filename };
}

async function readDocument(reference, filename) {
  const payload = await db.readBlob(reference, filename);
  return decryptBuffer(payload);
}

async function deleteDocument(reference, filename) {
  await db.deleteBlob(reference, filename);
}

module.exports = { saveDocument, readDocument, deleteDocument };
