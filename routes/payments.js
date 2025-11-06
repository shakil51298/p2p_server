const express = require('express');
const db = require('../config/database');
const router = express.Router();

// GET USER'S PAYMENT METHODS
router.get('/methods/:userId', async (req, res) => {
  try {
    const { userId } = req.params;

    const paymentMethods = await db.allAsync(`
      SELECT * FROM payment_methods 
      WHERE user_id = ? 
      ORDER BY is_default DESC, created_at DESC
    `, [userId]);

    res.json(paymentMethods);
  } catch (error) {
    console.error('Error fetching payment methods:', error);
    res.status(500).json({ message: 'Error fetching payment methods' });
  }
});

// ADD NEW PAYMENT METHOD
router.post('/methods', async (req, res) => {
  try {
    const {
      user_id,
      method_type,
      provider_name,
      account_name,
      account_number,
      bank_name,
      branch_code,
      wallet_address,
      phone_number,
      is_default
    } = req.body;

    // Validate required fields based on method type
    if (!user_id || !method_type || !provider_name) {
      return res.status(400).json({ message: 'Required fields missing' });
    }

    if (method_type === 'bank' && (!account_name || !account_number || !bank_name)) {
      return res.status(400).json({ message: 'Bank account details incomplete' });
    }

    if (method_type === 'digital_wallet' && !wallet_address) {
      return res.status(400).json({ message: 'Wallet address required' });
    }

    if (method_type === 'mobile_money' && !phone_number) {
      return res.status(400).json({ message: 'Phone number required for mobile money' });
    }

    // Check payment method limit
    const userMethods = await db.allAsync(
      'SELECT COUNT(*) as count FROM payment_methods WHERE user_id = ?',
      [user_id]
    );

    const maxMethods = await db.getAsync(
      'SELECT setting_value FROM admin_settings WHERE setting_key = ?',
      ['max_payment_methods_per_user']
    );

    const maxCount = maxMethods ? parseInt(maxMethods.setting_value) : 5;
    
    if (userMethods[0].count >= maxCount) {
      return res.status(400).json({ 
        message: `Maximum ${maxCount} payment methods allowed per user` 
      });
    }

    // If setting as default, unset other defaults
    if (is_default) {
      await db.runAsync(
        'UPDATE payment_methods SET is_default = 0 WHERE user_id = ?',
        [user_id]
      );
    }

    const result = await db.runAsync(
      `INSERT INTO payment_methods (
        user_id, method_type, provider_name, account_name, account_number,
        bank_name, branch_code, wallet_address, phone_number, is_default
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user_id,
        method_type,
        provider_name,
        account_name,
        account_number,
        bank_name,
        branch_code,
        wallet_address,
        phone_number,
        is_default ? 1 : 0
      ]
    );

    res.status(201).json({
      message: 'Payment method added successfully',
      methodId: result.lastID
    });

  } catch (error) {
    console.error('Error adding payment method:', error);
    res.status(500).json({ message: 'Error adding payment method' });
  }
});

// DELETE PAYMENT METHOD
router.delete('/methods/:methodId', async (req, res) => {
  try {
    const { methodId } = req.params;

    // Check if payment method is being used in any active orders
    const activeOrders = await db.allAsync(`
      SELECT COUNT(*) as count FROM payment_confirmations pc
      JOIN orders o ON pc.order_id = o.id
      WHERE pc.payment_method_id = ? AND o.status IN ('pending', 'paid')
    `, [methodId]);

    if (activeOrders[0].count > 0) {
      return res.status(400).json({ 
        message: 'Cannot delete payment method used in active orders' 
      });
    }

    const result = await db.runAsync(
      'DELETE FROM payment_methods WHERE id = ?',
      [methodId]
    );

    if (result.changes === 0) {
      return res.status(404).json({ message: 'Payment method not found' });
    }

    res.json({ message: 'Payment method deleted successfully' });
  } catch (error) {
    console.error('Error deleting payment method:', error);
    res.status(500).json({ message: 'Error deleting payment method' });
  }
});

// INITIATE PAYMENT (Create escrow with enhanced security)
router.post('/initiate', async (req, res) => {
  const transaction = await db.transaction(async (db) => {
    try {
      const { order_id, payment_method_id, transaction_reference, payment_proof } = req.body;

      // Get order details with validation
      const order = await db.getAsync(`
        SELECT o.*, pa.user_id as seller_id, pa.currency_to, u.name as seller_name
        FROM orders o 
        JOIN p2p_ads pa ON o.ad_id = pa.id 
        JOIN users u ON pa.user_id = u.id
        WHERE o.id = ?
      `, [order_id]);

      if (!order) {
        throw new Error('Order not found');
      }

      if (order.status !== 'pending') {
        throw new Error('Order is not in pending status');
      }

      // Verify payment method belongs to buyer
      const paymentMethod = await db.getAsync(
        'SELECT user_id FROM payment_methods WHERE id = ?',
        [payment_method_id]
      );

      if (!paymentMethod || paymentMethod.user_id !== order.buyer_id) {
        throw new Error('Invalid payment method');
      }

      // Calculate auto-release time (24 hours from now by default)
      const autoReleaseSetting = await db.getAsync(
        'SELECT setting_value FROM admin_settings WHERE setting_key = ?',
        ['escrow_auto_release_hours']
      );
      const autoReleaseHours = autoReleaseSetting ? parseInt(autoReleaseSetting.setting_value) : 24;
      const autoReleaseAt = new Date(Date.now() + autoReleaseHours * 60 * 60 * 1000);

      // Create escrow transaction
      const escrowResult = await db.runAsync(
        `INSERT INTO escrow_transactions (
          order_id, buyer_id, seller_id, amount, currency, status, auto_release_at
        ) VALUES (?, ?, ?, ?, ?, 'held', ?)`,
        [order_id, order.buyer_id, order.seller_id, order.total_price, order.currency_to, autoReleaseAt.toISOString()]
      );

      // Create payment confirmation record
      const paymentResult = await db.runAsync(
        `INSERT INTO payment_confirmations (
          order_id, buyer_id, payment_method_id, transaction_reference, 
          amount_paid, currency, payment_proof, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [order_id, order.buyer_id, payment_method_id, transaction_reference, order.total_price, order.currency_to, payment_proof]
      );

      // Update order status
      await db.runAsync(
        'UPDATE orders SET status = "paid" WHERE id = ?',
        [order_id]
      );

      // Create notification for seller
      await db.runAsync(
        `INSERT INTO notifications (user_id, title, message, type, related_order_id) 
         VALUES (?, 'Payment Received', 'Buyer has made payment for order #?', 'success', ?)`,
        [order.seller_id, order_id, order_id]
      );

      // Send real-time notification via Socket.io
      const io = req.app.get('io');
      if (io) {
        io.to(`user_${order.seller_id}`).emit('payment_received', {
          order_id: order_id,
          amount: order.total_price,
          currency: order.currency_to,
          buyer_id: order.buyer_id,
          escrow_id: escrowResult.lastID,
          auto_release_at: autoReleaseAt
        });

        io.to(`order_${order_id}`).emit('order_status_updated', {
          order_id: order_id,
          status: 'paid',
          message: 'Payment made and held in escrow'
        });
      }

      return {
        message: 'Payment initiated and funds held in escrow',
        escrowId: escrowResult.lastID,
        paymentId: paymentResult.lastID,
        autoReleaseAt: autoReleaseAt
      };

    } catch (error) {
      console.error('Error initiating payment:', error);
      throw error;
    }
  });

  try {
    const result = await transaction;
    res.status(201).json(result);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Error initiating payment' });
  }
});

// CONFIRM PAYMENT (Seller confirms receipt with enhanced checks)
router.post('/confirm', async (req, res) => {
  const transaction = await db.transaction(async (db) => {
    try {
      const { order_id, seller_id } = req.body;

      // Verify seller owns the order and order is in correct status
      const order = await db.getAsync(`
        SELECT o.*, pa.user_id as seller_id, u.name as buyer_name
        FROM orders o 
        JOIN p2p_ads pa ON o.ad_id = pa.id 
        JOIN users u ON o.buyer_id = u.id
        WHERE o.id = ? AND pa.user_id = ?
      `, [order_id, seller_id]);

      if (!order) {
        throw new Error('Order not found or unauthorized');
      }

      if (order.status !== 'paid') {
        throw new Error('Order is not in paid status');
      }

      // Check if escrow exists and is held
      const escrow = await db.getAsync(
        'SELECT * FROM escrow_transactions WHERE order_id = ? AND status = "held"',
        [order_id]
      );

      if (!escrow) {
        throw new Error('No held escrow found for this order');
      }

      // Update payment confirmation
      await db.runAsync(
        `UPDATE payment_confirmations 
         SET status = 'confirmed', confirmed_by = ?, confirmed_at = CURRENT_TIMESTAMP 
         WHERE order_id = ?`,
        [seller_id, order_id]
      );

      // Release escrow funds
      await db.runAsync(
        `UPDATE escrow_transactions 
         SET status = 'released', released_by = ?, released_at = CURRENT_TIMESTAMP, 
             release_reason = 'seller_confirmation'
         WHERE order_id = ?`,
        [seller_id, order_id]
      );

      // Complete the order
      await db.runAsync(
        'UPDATE orders SET status = "completed" WHERE id = ?',
        [order_id]
      );

      // Create notifications for both parties
      await db.runAsync(
        `INSERT INTO notifications (user_id, title, message, type, related_order_id) 
         VALUES (?, 'Payment Released', 'Funds have been released from escrow for order #?', 'success', ?)`,
        [seller_id, order_id, order_id]
      );

      await db.runAsync(
        `INSERT INTO notifications (user_id, title, message, type, related_order_id) 
         VALUES (?, 'Trade Completed', 'Seller has confirmed receipt of payment for order #?', 'success', ?)`,
        [order.buyer_id, order_id, order_id]
      );

      // Send real-time notifications
      const io = req.app.get('io');
      if (io) {
        io.to(`user_${order.buyer_id}`).emit('payment_released', {
          order_id: order_id,
          amount: order.total_price,
          currency: order.currency_to,
          released_to: seller_id
        });

        io.to(`order_${order_id}`).emit('order_status_updated', {
          order_id: order_id,
          status: 'completed',
          message: 'Payment confirmed and funds released to seller'
        });
      }

      return { message: 'Payment confirmed and funds released to seller' };

    } catch (error) {
      console.error('Error confirming payment:', error);
      throw error;
    }
  });

  try {
    const result = await transaction;
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Error confirming payment' });
  }
});

// AUTO RELEASE ESCROW (System function - can be called via cron job)
router.post('/auto-release', async (req, res) => {
  try {
    const { order_id } = req.body;

    const escrow = await db.getAsync(`
      SELECT et.*, o.buyer_id, pa.user_id as seller_id 
      FROM escrow_transactions et
      JOIN orders o ON et.order_id = o.id
      JOIN p2p_ads pa ON o.ad_id = pa.id
      WHERE et.order_id = ? AND et.status = 'held' AND et.auto_release_at <= datetime('now')
    `, [order_id]);

    if (!escrow) {
      return res.status(404).json({ message: 'No eligible escrow found for auto-release' });
    }

    // Auto-release the escrow
    await db.runAsync(
      `UPDATE escrow_transactions 
       SET status = 'released', released_at = CURRENT_TIMESTAMP, 
           release_reason = 'auto_release'
       WHERE order_id = ?`,
      [order_id]
    );

    await db.runAsync(
      'UPDATE orders SET status = "completed" WHERE id = ?',
      [order_id]
    );

    await db.runAsync(
      `UPDATE payment_confirmations 
       SET status = 'confirmed', confirmed_at = CURRENT_TIMESTAMP 
       WHERE order_id = ?`,
      [order_id]
    );

    // Notify both parties
    const io = req.app.get('io');
    if (io) {
      io.to(`user_${escrow.seller_id}`).emit('payment_released', {
        order_id: order_id,
        amount: escrow.amount,
        currency: escrow.currency,
        released_to: escrow.seller_id,
        reason: 'auto_release'
      });

      io.to(`user_${escrow.buyer_id}`).emit('order_completed', {
        order_id: order_id,
        message: 'Escrow automatically released after confirmation period'
      });
    }

    res.json({ message: 'Escrow automatically released' });

  } catch (error) {
    console.error('Error auto-releasing escrow:', error);
    res.status(500).json({ message: 'Error auto-releasing escrow' });
  }
});

// UPLOAD PAYMENT PROOF
router.post('/upload-proof', async (req, res) => {
  try {
    const { payment_id, proof_url } = req.body;

    await db.runAsync(
      'UPDATE payment_confirmations SET payment_proof = ? WHERE id = ?',
      [proof_url, payment_id]
    );

    res.json({ message: 'Payment proof uploaded successfully' });

  } catch (error) {
    console.error('Error uploading payment proof:', error);
    res.status(500).json({ message: 'Error uploading payment proof' });
  }
});

// GET ORDER PAYMENT DETAILS (Enhanced with escrow info)
router.get('/order/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const paymentDetails = await db.getAsync(`
      SELECT 
        pc.*,
        pm.method_type,
        pm.provider_name,
        pm.account_name,
        pm.account_number,
        pm.bank_name,
        pm.wallet_address,
        pm.phone_number,
        et.status as escrow_status,
        et.held_at,
        et.released_at,
        et.auto_release_at,
        et.release_reason,
        seller.name as seller_name,
        buyer.name as buyer_name
      FROM payment_confirmations pc
      LEFT JOIN payment_methods pm ON pc.payment_method_id = pm.id
      LEFT JOIN escrow_transactions et ON pc.order_id = et.order_id
      LEFT JOIN users seller ON et.seller_id = seller.id
      LEFT JOIN users buyer ON pc.buyer_id = buyer.id
      WHERE pc.order_id = ?
    `, [orderId]);

    if (!paymentDetails) {
      return res.status(404).json({ message: 'Payment details not found' });
    }

    res.json(paymentDetails);

  } catch (error) {
    console.error('Error fetching payment details:', error);
    res.status(500).json({ message: 'Error fetching payment details' });
  }
});

// GET ESCROW STATUS
router.get('/escrow/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const escrowDetails = await db.getAsync(`
      SELECT 
        et.*,
        seller.name as seller_name,
        buyer.name as buyer_name,
        o.status as order_status
      FROM escrow_transactions et
      JOIN users seller ON et.seller_id = seller.id
      JOIN users buyer ON et.buyer_id = buyer.id
      JOIN orders o ON et.order_id = o.id
      WHERE et.order_id = ?
    `, [orderId]);

    if (!escrowDetails) {
      return res.status(404).json({ message: 'Escrow not found for this order' });
    }

    res.json(escrowDetails);

  } catch (error) {
    console.error('Error fetching escrow details:', error);
    res.status(500).json({ message: 'Error fetching escrow details' });
  }
});

// CREATE DISPUTE (Enhanced with evidence and types)
router.post('/dispute', async (req, res) => {
  const transaction = await db.transaction(async (db) => {
    try {
      const {
        order_id,
        raised_by,
        dispute_type,
        reason,
        description,
        evidence
      } = req.body;

      // Verify user has rights to raise dispute and order exists
      const order = await db.getAsync(`
        SELECT o.*, pa.user_id as seller_id 
        FROM orders o 
        JOIN p2p_ads pa ON o.ad_id = pa.id 
        WHERE o.id = ? AND (o.buyer_id = ? OR pa.user_id = ?)
      `, [order_id, raised_by, raised_by]);

      if (!order) {
        throw new Error('Order not found or unauthorized');
      }

      if (order.status !== 'paid') {
        throw new Error('Disputes can only be raised for paid orders');
      }

      // Check if dispute already exists
      const existingDispute = await db.getAsync(
        'SELECT id FROM disputes WHERE order_id = ? AND status = "open"',
        [order_id]
      );

      if (existingDispute) {
        throw new Error('An open dispute already exists for this order');
      }

      const result = await db.runAsync(
        `INSERT INTO disputes (
          order_id, raised_by, dispute_type, reason, description, evidence
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [order_id, raised_by, dispute_type, reason, description, evidence]
      );

      // Update order status to disputed
      await db.runAsync(
        'UPDATE orders SET status = "disputed" WHERE id = ?',
        [order_id]
      );

      // Freeze escrow funds
      await db.runAsync(
        'UPDATE escrow_transactions SET status = "disputed" WHERE order_id = ?',
        [order_id]
      );

      // Notify the other party
      const otherPartyId = raised_by === order.buyer_id ? order.seller_id : order.buyer_id;
      
      await db.runAsync(
        `INSERT INTO notifications (user_id, title, message, type, related_order_id) 
         VALUES (?, 'Dispute Raised', 'A dispute has been raised for order #?', 'warning', ?)`,
        [otherPartyId, order_id, order_id]
      );

      // Send real-time notification
      const io = req.app.get('io');
      if (io) {
        io.to(`user_${otherPartyId}`).emit('dispute_raised', {
          order_id: order_id,
          raised_by: raised_by,
          dispute_type: dispute_type,
          reason: reason
        });

        io.to(`order_${order_id}`).emit('order_status_updated', {
          order_id: order_id,
          status: 'disputed',
          message: 'Dispute raised - escrow frozen'
        });
      }

      return {
        message: 'Dispute raised successfully',
        disputeId: result.lastID
      };

    } catch (error) {
      console.error('Error raising dispute:', error);
      throw error;
    }
  });

  try {
    const result = await transaction;
    res.status(201).json(result);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Error raising dispute' });
  }
});

// RESOLVE DISPUTE (Admin function)
router.post('/resolve-dispute', async (req, res) => {
  const transaction = await db.transaction(async (db) => {
    try {
      const {
        dispute_id,
        resolved_by,
        resolution,
        winner_id,
        refund_amount
      } = req.body;

      const dispute = await db.getAsync(`
        SELECT d.*, o.buyer_id, o.seller_id, et.amount, et.currency
        FROM disputes d
        JOIN orders o ON d.order_id = o.id
        JOIN escrow_transactions et ON d.order_id = et.order_id
        WHERE d.id = ? AND d.status = 'open'
      `, [dispute_id]);

      if (!dispute) {
        throw new Error('Dispute not found or already resolved');
      }

      // Update dispute
      await db.runAsync(
        `UPDATE disputes 
         SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP,
             resolution = ?, winner_id = ?, refund_amount = ?
         WHERE id = ?`,
        [resolved_by, resolution, winner_id, refund_amount, dispute_id]
      );

      // Handle escrow based on resolution
      if (winner_id === dispute.buyer_id) {
        // Refund buyer
        await db.runAsync(
          `UPDATE escrow_transactions 
           SET status = 'refunded', released_at = CURRENT_TIMESTAMP, 
               release_reason = 'dispute_refund', released_by = ?
           WHERE order_id = ?`,
          [resolved_by, dispute.order_id]
        );
      } else {
        // Release to seller
        await db.runAsync(
          `UPDATE escrow_transactions 
           SET status = 'released', released_at = CURRENT_TIMESTAMP, 
               release_reason = 'dispute_resolution', released_by = ?
           WHERE order_id = ?`,
          [resolved_by, dispute.order_id]
        );
      }

      // Update order status
      await db.runAsync(
        'UPDATE orders SET status = "completed" WHERE id = ?',
        [dispute.order_id]
      );

      // Notify both parties
      const io = req.app.get('io');
      if (io) {
        io.to(`user_${dispute.buyer_id}`).emit('dispute_resolved', {
          dispute_id: dispute_id,
          resolution: resolution,
          winner_id: winner_id,
          refund_amount: refund_amount
        });

        io.to(`user_${dispute.seller_id}`).emit('dispute_resolved', {
          dispute_id: dispute_id,
          resolution: resolution,
          winner_id: winner_id,
          refund_amount: refund_amount
        });
      }

      return { message: 'Dispute resolved successfully' };

    } catch (error) {
      console.error('Error resolving dispute:', error);
      throw error;
    }
  });

  try {
    const result = await transaction;
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Error resolving dispute' });
  }
});

// GET DISPUTE DETAILS
router.get('/dispute/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;

    const dispute = await db.getAsync(`
      SELECT d.*, 
             raiser.name as raised_by_name,
             resolver.name as resolved_by_name,
             winner.name as winner_name
      FROM disputes d
      LEFT JOIN users raiser ON d.raised_by = raiser.id
      LEFT JOIN users resolver ON d.resolved_by = resolver.id
      LEFT JOIN users winner ON d.winner_id = winner.id
      WHERE d.order_id = ?
    `, [orderId]);

    if (!dispute) {
      return res.status(404).json({ message: 'Dispute not found' });
    }

    res.json(dispute);

  } catch (error) {
    console.error('Error fetching dispute:', error);
    res.status(500).json({ message: 'Error fetching dispute' });
  }
});

module.exports = router;