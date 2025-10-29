require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');

const app = express();
app.use(express.json());

// Create a MySQL connection pool
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
});

// Health check endpoint
app.get('/health', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Get all cases
app.get('/cases', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM cases ORDER BY id DESC');
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Add a new case
app.post('/cases', async (req, res) => {
  const { case_name, form_type, receipt_number, case_date, last_update } = req.body || {};

  if (!case_name || !form_type || !receipt_number || !case_date) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const [result] = await pool.execute(
      `INSERT INTO cases (case_name, form_type, receipt_number, case_date, last_update)
       VALUES (?, ?, ?, ?, ?)`,
      [case_name, form_type, receipt_number, case_date, last_update || null]
    );
    res.status(201).json({ id: result.insertId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API running at http://localhost:${port}`));
