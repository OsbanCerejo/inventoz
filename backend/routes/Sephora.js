require("dotenv").config();
const express = require("express");
const router = express.Router();
const { auth } = require("../middleware/auth");
const { checkPermission } = require("../middleware/permissions");
// Phase 0 security: these spent the paid RapidAPI quota for anyone. They now need a login and products view.
// (No screen links to them today.)
const axios = require("axios");
const API_KEY = process.env.X_RAPID_API_KEY;
const BASE_URL = process.env.X_RAPID_BASE_URL;
const HOST = process.env.X_RAPID_HOST;

router.get("/search", auth, checkPermission("products", "view"), async (req, res) => {
  const { searchString, searchType } = req.query;
  // console.log(searchType);
  // console.log(searchString);

  try {
    const response = await axios.get(`${BASE_URL}/products/search-by-barcode`, {
      params: {
        upccode: searchString,
      },
      headers: {
        "x-rapidapi-key": API_KEY,
        "x-rapidapi-host": HOST,
      },
    });

    const productDetails = response.data;
    // console.log(productDetails);
    res.json(productDetails);
  } catch (error) {
    console.error("Error fetching product details:", error.message);
    if (!res.headersSent) res.status(502).json({ error: "Failed to fetch product details" });
  }
});

router.get("/getMoreDetails", auth, checkPermission("products", "view"), async (req, res) => {
  const { productId, skuId } = req.query;
  // console.log("Product ID : ", productId);
  // console.log("SKU ID : ", skuId);

  try {
    const response = await axios.get(`${BASE_URL}/us/products/v2/detail`, {
      params: {
        productId: productId,
        preferedSku: skuId,
      },
      headers: {
        "x-rapidapi-key": API_KEY,
        "x-rapidapi-host": HOST,
      },
    });

    const productDetails = response.data;
    res.json(productDetails);
  } catch (error) {
    console.error("Error fetching product details:", error.message);
    if (!res.headersSent) res.status(502).json({ error: "Failed to fetch product details" });
  }
});

module.exports = router;
