"use strict";

// Routes of the receiving package, mounted by http/router.js. Owned by the receiving work package.
const express = require("express");

// eslint-disable-next-line no-unused-vars
const createReceivingRouter = (deps) => express.Router();

module.exports = { createReceivingRouter };
