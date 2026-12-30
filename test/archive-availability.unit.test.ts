import assert from "node:assert/strict";
import test from "node:test";
import { TosRequestError } from "../src/data/extensions/tos-datastore/response.js";
import { isStorageUnavailable } from "../src/project/archive-availability.js";

test("network, credential, permission and disk failures mean the storage failed; answers about a record do not", () => {
  const system = (code: unknown) => Object.assign(new Error("failed"), { code });
  const unavailable = [new TosRequestError("NETWORK_ERROR"), new TosRequestError("AccessDenied", 403), new TosRequestError("InternalError", 503),
    system("TOS_CREDENTIALS_ERROR"), system("ENOENT"), system("ENOTDIR"), system("EACCES"), system("EIO")];
  const answered = [new TosRequestError("ABORTED"), new TosRequestError("PreconditionFailed", 412), system("EEXIST"),
    system("REVISION_CONFLICT"), system("MODEL_INCOMPATIBLE"), system(17), new SyntaxError("damaged JSON"), undefined];
  for (const error of unavailable) assert.equal(isStorageUnavailable(error), true, String(error));
  for (const error of answered) assert.equal(isStorageUnavailable(error), false, String(error));
});
