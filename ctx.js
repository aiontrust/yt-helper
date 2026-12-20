import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
export const als = new AsyncLocalStorage();
export const store = () => { const s = als.getStore(); if (!s) throw new Error("no request context"); return s; };
export const userFile = (name) => path.join(store().dir, name);
