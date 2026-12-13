"use strict";

// Questions in the backend console (Easypanel > backend > Console) for the owner scripts. Hidden input prints nothing
// while typing, so a password never appears on the screen or in the console's scrollback.

const readline = require("readline");

const ask = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer || "").trim());
    });
  });

const askHidden = (question) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    // eslint-disable-next-line no-underscore-dangle
    rl._writeToOutput = (text) => {
      if (!muted) process.stdout.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(String(answer || ""));
    });
    muted = true;
  });

module.exports = { ask, askHidden };
