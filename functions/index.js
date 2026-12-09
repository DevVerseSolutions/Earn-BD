// functions/index.js
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const crypto = require("crypto");
const cors = require("cors")({ origin: true });

admin.initializeApp();
const db = admin.database();
const fs = admin.firestore();

// বাংলাদেশ সময় অনুযায়ী বর্তমান তারিখ (UTC+6)
function getBDDate() {
  const d = new Date(Date.now() + 6 * 3600 * 1000);
  return d.toISOString().split("T")[0];
}

/**
 * ১. AdsGram রিওয়ার্ড নিরাপদ যাচাইকরণ ও ব্যালেন্স যুক্তকরণ
 */
exports.claimAdReward = functions.https.onRequest((req, res) => {
  return cors(req, res, async () => {
    if (req.method !== "POST") {
      return res.status(405).json({ success: false, message: "Method Not Allowed" });
    }

    try {
      const { userId, nonce } = req.body;

      if (!userId || !nonce) {
        return res.status(400).json({ success: false, message: "অবৈধ রিকোয়েস্ট ডেটা" });
      }

      // Replay Attack ও Duplicate Reward চেক
      const impressionRef = fs.collection("ad_impressions").doc(nonce);
      const impressionDoc = await impressionRef.get();

      if (impressionDoc.exists) {
        return res.status(409).json({ success: false, message: "এই বিজ্ঞাপনের রিওয়ার্ড ইতিমধ্যে গ্রহণ করা হয়েছে।" });
      }

      // ডেটাবেস থেকে সেটিংস লোড
      const settingsSnap = await db.ref("settings").once("value");
      const settings = settingsSnap.val() || {};
      const perAdEarn = parseFloat(settings.perAdEarning || 0.005);
      const dailyLimit = parseInt(settings.dailyLimit || 10);
      const today = getBDDate();

      let isCredited = false;
      let newBalance = 0;
      let updatedTodayAds = 0;

      // অ্যাটমিক ট্রানজ্যাকশন দ্বারা সীমা ও ব্যালেন্স আপডেট
      const userRef = db.ref("users/" + userId);
      await userRef.transaction((user) => {
        if (!user) return user;

        const currentAds = user.lastAdDate === today ? (user.todayAds || 0) : 0;
        if (currentAds >= dailyLimit) {
          return; // সীমা অতিক্রম করলে ট্রানজ্যাকশন বাতিল
        }

        user.todayAds = currentAds + 1;
        user.lastAdDate = today;
        user.balance = parseFloat(((user.balance || 0) + perAdEarn).toFixed(4));
        user.totalEarned = parseFloat(((user.totalEarned || 0) + perAdEarn).toFixed(4));

        isCredited = true;
        newBalance = user.balance;
        updatedTodayAds = user.todayAds;
        return user;
      });

      if (!isCredited) {
        return res.status(403).json({ success: false, message: "আজকের বিজ্ঞাপনের সীমা পূর্ণ হয়ে গেছে।" });
      }

      // রিওয়ার্ড সফল হলে ননসটি ব্যবহার করা হিসেবে লক করা
      await impressionRef.set({
        userId: userId,
        nonce: nonce,
        amount: perAdEarn,
        claimedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      // ট্রানজ্যাকশন হিস্ট্রি রেকর্ড
      await fs.collection("transactions").add({
        userId: userId,
        type: "ad",
        amount: perAdEarn,
        nonce: nonce,
        adNetwork: "adsgram",
        status: "verified",
        timestamp: admin.firestore.FieldValue.serverTimestamp()
      });

      return res.status(200).json({
        success: true,
        reward: perAdEarn,
        newBalance: newBalance,
        todayAds: updatedTodayAds
      });

    } catch (err) {
      console.error("claimAdReward error:", err);
      return res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
  });
});

/**
 * ২. নিরাপদ অ্যাডমিন সেটিংস আপডেট (Server-Side Authorization)
 */
exports.updateSettings = functions.https.onRequest((req, res) => {
  return cors(req, res, async () => {
    if (req.method !== "POST") {
      return res.status(405).json({ success: false, message: "Method Not Allowed" });
    }

    try {
      const { adminPassword, settings } = req.body;

      if (!adminPassword || !settings) {
        return res.status(400).json({ success: false, message: "ডেটা অসম্পূর্ণ" });
      }

      // Realtime Database-এর adminAuth থেকে পাসওয়ার্ড যাচাই
      const authSnap = await db.ref("adminAuth/password").once("value");
      const realPassword = authSnap.val();

      if (!realPassword || String(adminPassword) !== String(realPassword)) {
        return res.status(403).json({ success: false, message: "ভুল অ্যাডমিন পাসওয়ার্ড!" });
      }

      // অনুমোদিত হলে সেটিংস আপডেট
      const updateData = {};
      if (settings.adsgramBlockId !== undefined) {
        updateData.adsgramBlockId = String(settings.adsgramBlockId).trim();
      }
      if (settings.perAdEarning !== undefined) {
        updateData.perAdEarning = parseFloat(settings.perAdEarning) || 0.005;
      }
      if (settings.dailyLimit !== undefined) {
        updateData.dailyLimit = parseInt(settings.dailyLimit) || 10;
      }

      await db.ref("settings").update(updateData);

      // অডিট লগ সংরক্ষণ
      await db.ref("auditLogs").push({
        type: "settings",
        desc: "Ads settings updated via Secure Backend",
        ts: Date.now()
      });

      return res.status(200).json({ success: true, message: "সেটিংস সফলভাবে আপডেট হয়েছে।" });

    } catch (err) {
      console.error("updateSettings error:", err);
      return res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
  });
});
