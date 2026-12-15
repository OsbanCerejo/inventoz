"use strict";

// One failed request must not stop the server (speed fixes, group 1).
//
// Express 4 only catches errors thrown before a handler's first await. When an async handler failed outside its own
// try/catch (for example no database connection was free, or a query was refused), nobody caught the error and Node
// stopped the whole server: everyone lost their request and waited for the restart.
//
// installAsyncErrors() passes such an error to Express's error handling, exactly as if the handler had called
// next(error). answerAsyncErrors, added after the last route, then answers that one request with a 500 and writes the
// error to the log. Handlers that catch their own errors, and errors that already reached Express another way, behave
// exactly as before.

const { types } = require("util");
const { answeredInFull } = require("./zipAnswers");

const failedRequests = new WeakSet();

/** Passes an error nobody caught to Express, once per request. Express reads next("route") specially: always an Error. */
const fail = (req, next, error) => {
  failedRequests.add(req);
  next(error instanceof Error ? error : new Error(`Request failed: ${String(error)}`));
};

/** Makes Express pass a rejected handler to its error handling. Safe to call more than once. */
const installAsyncErrors = () => {
  // eslint-disable-next-line global-require
  const Layer = require("express/lib/router/layer");
  if (Layer.prototype.handle_request.passesAsyncErrors) return;
  // Express 4.21's own function, plus the last line.
  const handleRequest = function handle(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // an error handler, not a request handler
    let returned;
    try {
      returned = fn(req, res, next);
    } catch (error) {
      return next(error);
    }
    if (types.isPromise(returned)) returned.catch((error) => fail(req, next, error));
    return undefined;
  };
  handleRequest.passesAsyncErrors = true;
  Layer.prototype.handle_request = handleRequest;
};

/** For an async function Express doesn't call itself (the callback of a file upload): its error is passed on too. */
const passAsyncErrors = (req, next, fn) => (...args) => {
  fn(...args).catch((error) => fail(req, next, error));
};

/** The last error handler: answers requests that failed as above. Every other error goes to Express, as before. */
const answerAsyncErrors = (error, req, res, next) => {
  if (!failedRequests.has(req)) return next(error);
  console.error(`Request failed: ${req.method} ${String(req.originalUrl || req.url).split("?")[0]}`, error);
  if (res.headersSent) {
    // The answer had already gone out (or is being zipped): nothing to add. Half an answer is cut off, as Express does.
    if (!answeredInFull(res)) req.socket.destroy();
    return undefined;
  }
  return res.status(500).json({ error: "Something went wrong on the server. Please try again." });
};

module.exports = { installAsyncErrors, passAsyncErrors, answerAsyncErrors };
