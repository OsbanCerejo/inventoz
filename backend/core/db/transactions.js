"use strict";

// What a route does when its transaction fails.
//
// When two people need the same rows at the same moment, MySQL can break one of them off (a deadlock) and undo
// everything that one did. Sequelize then marks the transaction as finished, and rolling it back once more fails with
// its own error, which hides the real one. The same goes for a failed commit, and for an error after the commit.

const DEADLOCK = 1213;

/** For a catch block: undoes the transaction, unless that has happened already (or it was saved). */
const rollbackIfOpen = async (transaction) => {
  if (transaction && !transaction.finished) await transaction.rollback();
};

/** True when MySQL broke the work off and undid all of it, so the same work can safely be done again from the start. */
const isDeadlock = (error) => (error?.parent?.errno ?? error?.original?.errno ?? error?.errno) === DEADLOCK;

module.exports = { rollbackIfOpen, isDeadlock };
