const express = require('express');
const db = require('../config/database');
const router = express.Router();

// CREATE NEW ORDER
router.post('/create', async (req, res) => {
  try {
    const { ad_id, amount, buyer_id } = req.body;
    
    console.log('🟡 ORDER CREATE: Received request', { ad_id, amount, buyer_id });

    // Validate input
    if (!ad_id || !amount || !buyer_id) {
      return res.status(400).json({ 
        message: 'ad_id, amount, and buyer_id are required',
        received: req.body
      });
    }

    // Get ad details
    const ad = await db.getAsync(
      'SELECT * FROM p2p_ads WHERE id = ? AND status = "active"',
      [ad_id]
    );

    console.log('🟡 Found ad:', ad);

    if (!ad) {
      return res.status(404).json({ message: 'Ad not found or not active' });
    }

    // Check if user is trying to trade with themselves
    if (parseInt(buyer_id) === parseInt(ad.user_id)) {
      return res.status(400).json({ 
        message: 'You cannot create an order for your own ad' 
      });
    }

    // Check if amount is within limits
    if (amount < ad.min_amount) {
      return res.status(400).json({ 
        message: `Amount must be at least ${ad.min_amount}` 
      });
    }

    if (amount > ad.max_amount) {
      return res.status(400).json({ 
        message: `Amount cannot exceed ${ad.max_amount}` 
      });
    }

    // Check if enough amount is available
    if (amount > ad.amount_available) {
      return res.status(400).json({ 
        message: `Only ${ad.amount_available} available, requested ${amount}` 
      });
    }

    // Calculate total price
    const total_price = amount * ad.exchange_rate;
    
    // Set countdown (30 minutes from now) - This will be used for seller payment timer
    const countdown_end = new Date(Date.now() + 30 * 60 * 1000);

    console.log('🟡 Creating order with buyer_id:', buyer_id);

    // Create order
    const result = await db.runAsync(
      `INSERT INTO orders (ad_id, buyer_id, amount, total_price, status, countdown_end) 
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [ad_id, buyer_id, amount, total_price, countdown_end.toISOString()]
    );

    console.log('🟢 Order created with ID:', result.lastID);

    // Update available amount in ad
    const new_available = ad.amount_available - amount;
    await db.runAsync(
      'UPDATE p2p_ads SET amount_available = ? WHERE id = ?',
      [new_available, ad_id]
    );

    console.log('🟢 Updated ad available amount to:', new_available);

    // If ad is fully taken, mark as completed
    if (new_available <= 0) {
      await db.runAsync(
        'UPDATE p2p_ads SET status = "completed" WHERE id = ?',
        [ad_id]
      );
      console.log('🟢 Ad marked as completed');
    }

    // === NOTIFICATION: Notify the seller about new order ===
    try {
      const io = req.app.get('io');
      if (io) {
        // Get buyer details for notification
        const buyer = await db.getAsync('SELECT name FROM users WHERE id = ?', [buyer_id]);
        const buyerName = buyer ? buyer.name : 'Unknown Buyer';

        // Send notification to seller with proper data
        io.to(`user_${ad.user_id}`).emit('new_order', {
          id: result.lastID,
          ad_title: ad.title || 'Your Ad',
          buyer_id: buyer_id,
          buyer_name: buyerName,
          amount: amount,
          total_price: total_price,
          currency_from: ad.currency_from || 'USD',
          currency_to: ad.currency_to || 'EUR',
          exchange_rate: ad.exchange_rate,
          created_at: new Date().toISOString()
        });
        
        console.log(`🔔 Notification sent to seller ${ad.user_id} for order ${result.lastID}`);
      }
    } catch (notifyError) {
      console.error('🔴 Error sending notification:', notifyError);
    }

    res.status(201).json({
      message: 'Order created successfully!',
      order: {
        id: result.lastID,
        ad_id,
        amount,
        total_price,
        status: 'pending',
        countdown_end,
        currency_from: ad.currency_from,
        currency_to: ad.currency_to
      }
    });

  } catch (error) {
    console.error('🔴 ORDER CREATE ERROR:', error);
    res.status(500).json({ 
      message: 'Error creating order: ' + error.message
    });
  }
});

// GET USER'S ORDERS
router.get('/my-orders', async (req, res) => {
  try {
    const user_id = req.query.user_id;

    if (!user_id) {
      return res.status(400).json({ message: 'user_id is required' });
    }

    console.log('🟡 Fetching orders for user:', user_id);

    const orders = await db.allAsync(`
      SELECT 
        o.*,
        pa.currency_from,
        pa.currency_to,
        pa.exchange_rate,
        seller.name as seller_name,
        buyer.name as buyer_name,
        seller.id as seller_id,
        buyer.id as buyer_id
      FROM orders o
      JOIN p2p_ads pa ON o.ad_id = pa.id
      JOIN users seller ON pa.user_id = seller.id
      JOIN users buyer ON o.buyer_id = buyer.id
      WHERE o.buyer_id = ? OR pa.user_id = ?
      ORDER BY o.created_at DESC
    `, [user_id, user_id]);

    console.log(`🟡 Found ${orders.length} orders for user ${user_id}`);
    res.json(orders);
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ message: 'Error fetching orders' });
  }
});

// UPDATE ORDER STATUS
router.put('/:orderId/status', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, user_id } = req.body;

    const validStatuses = ['pending', 'paid', 'completed', 'disputed', 'cancelled'];
    
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    // Get order to verify permissions
    const order = await db.getAsync(`
      SELECT o.*, pa.user_id as seller_id 
      FROM orders o 
      JOIN p2p_ads pa ON o.ad_id = pa.id 
      WHERE o.id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Verify user has permission to update this order
    if (user_id !== order.buyer_id && user_id !== order.seller_id) {
      return res.status(403).json({ message: 'Unauthorized to update this order' });
    }

    // Status transition validation
    if (status === 'paid' && order.status !== 'pending') {
      return res.status(400).json({ message: 'Can only mark pending orders as paid' });
    }

    if (status === 'completed' && order.status !== 'paid') {
      return res.status(400).json({ message: 'Can only complete paid orders' });
    }

    await db.runAsync(
      'UPDATE orders SET status = ? WHERE id = ?',
      [status, orderId]
    );

    // === NOTIFICATION: Notify both parties about status change ===
    try {
      const io = req.app.get('io');
      if (io) {
        // Get order details for notification
        const updatedOrder = await db.getAsync(`
          SELECT o.*, pa.user_id as seller_id, o.buyer_id, pa.title as ad_title
          FROM orders o 
          JOIN p2p_ads pa ON o.ad_id = pa.id 
          WHERE o.id = ?
        `, [orderId]);

        if (updatedOrder) {
          // Notify seller
          io.to(`user_${updatedOrder.seller_id}`).emit('order_status_updated', {
            order_id: orderId,
            status: status,
            ad_title: updatedOrder.ad_title,
            updated_by: user_id,
            updated_at: new Date().toISOString()
          });

          // Notify buyer
          io.to(`user_${updatedOrder.buyer_id}`).emit('order_status_updated', {
            order_id: orderId,
            status: status,
            ad_title: updatedOrder.ad_title,
            updated_by: user_id,
            updated_at: new Date().toISOString()
          });

          console.log(`🔔 Status update notifications sent for order ${orderId}`);
        }
      }
    } catch (notifyError) {
      console.error('🔴 Error sending status notification:', notifyError);
    }

    res.json({ 
      message: 'Order status updated successfully',
      orderId,
      status
    });

  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ message: 'Error updating order status' });
  }
});

// REQUEST BANK ACCOUNT
router.post('/:orderId/request-bank', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { requested_by } = req.body;

    // Get order details
    const order = await db.getAsync(`
      SELECT o.*, pa.user_id as seller_id, o.buyer_id 
      FROM orders o 
      JOIN p2p_ads pa ON o.ad_id = pa.id 
      WHERE o.id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Only buyer can request bank account
    if (parseInt(requested_by) !== parseInt(order.buyer_id)) {
      return res.status(403).json({ message: 'Only buyer can request bank account' });
    }

    // Send notification to seller
    const io = req.app.get('io');
    if (io) {
      io.to(`user_${order.seller_id}`).emit('bank_account_requested', {
        order_id: orderId,
        requested_by: requested_by,
        message: 'Buyer is requesting your bank account details',
        created_at: new Date().toISOString()
      });

      // Also send to order room for chat
      io.to(`order_${orderId}`).emit('system_message', {
        order_id: orderId,
        message: 'Buyer has requested bank account details',
        message_type: 'system',
        created_at: new Date().toISOString()
      });
    }

    res.json({ 
      message: 'Bank account request sent to seller',
      orderId
    });

  } catch (error) {
    console.error('Error requesting bank account:', error);
    res.status(500).json({ message: 'Error requesting bank account' });
  }
});

// CONFIRM BANK ACCOUNT SENT
router.post('/:orderId/confirm-bank-sent', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { confirmed_by } = req.body;

    // Get order details
    const order = await db.getAsync(`
      SELECT o.*, pa.user_id as seller_id, o.buyer_id 
      FROM orders o 
      JOIN p2p_ads pa ON o.ad_id = pa.id 
      WHERE o.id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Only seller can confirm bank account sent
    if (parseInt(confirmed_by) !== parseInt(order.seller_id)) {
      return res.status(403).json({ message: 'Only seller can confirm bank account sent' });
    }

    // Send notification to buyer
    const io = req.app.get('io');
    if (io) {
      io.to(`user_${order.buyer_id}`).emit('bank_account_provided', {
        order_id: orderId,
        provided_by: confirmed_by,
        message: 'Seller has provided bank account details in chat',
        created_at: new Date().toISOString()
      });

      // Also send to order room for chat
      io.to(`order_${orderId}`).emit('system_message', {
        order_id: orderId,
        message: 'Seller has provided bank account details',
        message_type: 'system',
        created_at: new Date().toISOString()
      });
    }

    res.json({ 
      message: 'Bank account sent confirmation notified to buyer',
      orderId
    });

  } catch (error) {
    console.error('Error confirming bank account sent:', error);
    res.status(500).json({ message: 'Error confirming bank account sent' });
  }
});

// CONFIRM ACCOUNT DETAILS SENT (Buyer sends receiving account)
router.post('/:orderId/confirm-account-sent', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { sent_by } = req.body;

    // Get order details
    const order = await db.getAsync(`
      SELECT o.*, pa.user_id as seller_id, o.buyer_id 
      FROM orders o 
      JOIN p2p_ads pa ON o.ad_id = pa.id 
      WHERE o.id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Only buyer can confirm account details sent
    if (parseInt(sent_by) !== parseInt(order.buyer_id)) {
      return res.status(403).json({ message: 'Only buyer can confirm account details sent' });
    }

    // Update order countdown (start seller timer)
    const countdown_end = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
    
    await db.runAsync(
      'UPDATE orders SET countdown_end = ? WHERE id = ?',
      [countdown_end.toISOString(), orderId]
    );

    // Send notification to seller
    const io = req.app.get('io');
    if (io) {
      io.to(`user_${order.seller_id}`).emit('account_details_provided', {
        order_id: orderId,
        provided_by: sent_by,
        message: 'Buyer has provided receiving account details in chat',
        countdown_end: countdown_end,
        created_at: new Date().toISOString()
      });

      // Also send to order room for chat
      io.to(`order_${orderId}`).emit('system_message', {
        order_id: orderId,
        message: 'Buyer has provided receiving account details. Timer started for seller payment.',
        message_type: 'system',
        countdown_end: countdown_end,
        created_at: new Date().toISOString()
      });
    }

    res.json({ 
      message: 'Account details sent confirmation notified to seller',
      orderId,
      countdown_end
    });

  } catch (error) {
    console.error('Error confirming account details sent:', error);
    res.status(500).json({ message: 'Error confirming account details sent' });
  }
});

// CANCEL ORDER
router.post('/:orderId/cancel', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { cancelled_by, reason } = req.body;

    // Get order details
    const order = await db.getAsync(`
      SELECT o.*, pa.user_id as seller_id, o.buyer_id, pa.amount_available
      FROM orders o 
      JOIN p2p_ads pa ON o.ad_id = pa.id 
      WHERE o.id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Verify user has permission to cancel this order
    if (cancelled_by !== order.buyer_id && cancelled_by !== order.seller_id) {
      return res.status(403).json({ message: 'Unauthorized to cancel this order' });
    }

    // Update order status to cancelled
    await db.runAsync(
      'UPDATE orders SET status = "cancelled" WHERE id = ?',
      [orderId]
    );

    // Return amount to ad if order was pending
    if (order.status === 'pending') {
      const new_available = order.amount_available + order.amount;
      await db.runAsync(
        'UPDATE p2p_ads SET amount_available = ?, status = "active" WHERE id = ?',
        [new_available, order.ad_id]
      );
    }

    // Send notification to other party
    const io = req.app.get('io');
    if (io) {
      const otherPartyId = cancelled_by === order.buyer_id ? order.seller_id : order.buyer_id;
      
      io.to(`user_${otherPartyId}`).emit('order_cancelled', {
        order_id: orderId,
        cancelled_by: cancelled_by,
        reason: reason,
        created_at: new Date().toISOString()
      });

      io.to(`order_${orderId}`).emit('system_message', {
        order_id: orderId,
        message: `Order cancelled by user ${cancelled_by}`,
        message_type: 'system',
        created_at: new Date().toISOString()
      });
    }

    res.json({ 
      message: 'Order cancelled successfully',
      orderId
    });

  } catch (error) {
    console.error('Error cancelling order:', error);
    res.status(500).json({ message: 'Error cancelling order' });
  }
});

module.exports = router;