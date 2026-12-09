import { runtimeProcess } from "../../src/meta/process.ts";

const darwin = runtimeProcess.platform === "darwin";

export const CLOSED = darwin ? "Operation not permitted" : "No such file or directory";

export const CLOSED_CODE = darwin ? "EPERM" : "ENOENT";
