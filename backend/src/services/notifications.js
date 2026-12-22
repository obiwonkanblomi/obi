const { query } = require('../db');

async function createNotification(app, {
  userId,
  type,
  title,
  body,
  data = {},
}) {
  try {
    const result = await query(
      `INSERT INTO notifications
        (user_id, type, title, body, data)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [userId, type, title, body, JSON.stringify(data)]
    );

    const notification = result.rows[0];

    const io = app.get('io');
    const userSockets = app.get('userSockets');
    const socketId = userSockets.get(userId);

    if (io && socketId) {
      io.to(socketId).emit('notification', notification);
    }

    return notification;
  } catch (error) {
    console.error('Notification error:', error);
  }
}

// Fan a single notification out to all of a creator's followers in ONE
// INSERT (a row per follower via INSERT ... SELECT) instead of N per-follower
// round-trips. The prior loop did one INSERT per follower, so a creator with
// thousands of followers going live meant thousands of sequential inserts on
// the event loop — the practical go-live bottleneck. After the insert we emit
// the socket event only to followers who are currently connected (an in-memory
// Map lookup per returned row — cheap; the DB round-trips were the cost).
async function notifyFollowers(app, {
  creatorId,
  type,
  title,
  body,
  data = {},
}) {
  try {
    const result = await query(
      `INSERT INTO notifications (user_id, type, title, body, data)
       SELECT follower_id, $2, $3, $4, $5
         FROM follows
        WHERE following_id = $1
       RETURNING *`,
      [creatorId, type, title, body, JSON.stringify(data)]
    );

    const io = app.get('io');
    const userSockets = app.get('userSockets');
    if (io && userSockets) {
      for (const notification of result.rows) {
        const socketId = userSockets.get(notification.user_id);
        if (socketId) io.to(socketId).emit('notification', notification);
      }
    }

    return result.rows;
  } catch (error) {
    console.error('notifyFollowers error:', error);
    return [];
  }
}

module.exports = { createNotification, notifyFollowers };
