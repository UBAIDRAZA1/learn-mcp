-- Migration 0001: Load the messy flat sales spreadsheet into staging.flat_sales.
-- This table intentionally contains 1NF, 2NF, and 3NF violations plus update,
-- insert, and delete anomalies so we can demonstrate why normalization matters.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  org_id TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL CHECK (order_status IN ('completed', 'cancelled', 'refunded')),
  customer_code TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_code TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_description TEXT NOT NULL,
  quantity_raw TEXT NOT NULL,
  unit_price_raw TEXT NOT NULL,
  catalog_price_raw TEXT NOT NULL,
  line_total NUMERIC(10, 2) NOT NULL CHECK (line_total >= 0)
);

-- Seed one full year of realistic Stockroom B2B sales (2025-12 through 2026-11)
-- into the demo company ('demo-stockroom').
INSERT INTO staging.flat_sales (
  org_id, row_number, order_id, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_description,
  quantity_raw, unit_price_raw, catalog_price_raw, line_total
)
SELECT
  v.org_id, v.row_number, v.order_id, v.order_date, v.order_status,
  v.customer_code, v.customer_name, v.customer_email, v.customer_city,
  v.product_sku, v.product_name, v.category_code, v.category_name, v.category_description,
  v.quantity_raw, v.unit_price_raw, v.catalog_price_raw, v.line_total
FROM (
  VALUES
    ('demo-stockroom', 1,  'ORD-1001', DATE '2025-12-08', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '2',    '220.00',         '220.00',         440.00),
    ('demo-stockroom', 2,  'ORD-1001', DATE '2025-12-08', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-LBL-02', 'Shipping Label Roll (1000pk)',         'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '5',    '18.00',          '18.00',          90.00),
    ('demo-stockroom', 3,  'ORD-1002', DATE '2025-12-19', 'completed', 'CUST-02', 'Amina Tariq',      'amina@crescentmart.example',   'Lahore',    'SKU-PRN-01', 'Thermal Label Printer',                'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '2',    '149.00',         '149.00',         298.00),
    ('demo-stockroom', 4,  'ORD-1003', DATE '2026-01-11', 'completed', 'CUST-03', 'Zainab Textiles',  'zainab@zainabtextiles.example','Faisalabad','SKU-PKG-01', 'Heavy-Duty Corrugated Boxes (50pk)',   'CAT-PKG', 'Packaging Supplies',  'Shipping boxes and fulfillment tape',               '6',    '42.00',          '42.00',          252.00),
    -- 1NF violation: two products packed into comma-separated cells on one row.
    ('demo-stockroom', 5,  'ORD-1004', DATE '2026-01-24', 'completed', 'CUST-04', 'Omar Pharmacy',    'omar@omarpharmacy.example',    'Islamabad', 'SKU-PRN-01, SKU-SCN-02', 'Thermal Label Printer, Barcode Scanner', 'CAT-LBL, CAT-POS', 'Labeling & Printing, POS Hardware', 'Thermal printers and shipping labels, Countertop terminals and scanners', '1, 2', '149.00, 89.00', '149.00, 89.00', 327.00),
    ('demo-stockroom', 6,  'ORD-1005', DATE '2026-02-06', 'completed', 'CUST-05', 'Nadia Grocers',    'nadia@nadiagrocers.example',   'Lahore',    'SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '3',    '220.00',         '220.00',         660.00),
    ('demo-stockroom', 7,  'ORD-1006', DATE '2026-02-17', 'completed', 'CUST-02', 'Amina Tariq',      'amina@crescentmart.example',   'Lahore',    'SKU-LBL-02', 'Shipping Label Roll (1000pk)',         'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '10',   '18.00',          '18.00',          180.00),
    ('demo-stockroom', 8,  'ORD-1007', DATE '2026-03-05', 'completed', 'CUST-06', 'Hassan Auto',      'hassan@hassanauto.example',    'Rawalpindi','SKU-SCN-02', 'Barcode Scanner',                      'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '4',    '89.00',          '89.00',          356.00),
    ('demo-stockroom', 9,  'ORD-1008', DATE '2026-03-21', 'cancelled', 'CUST-07', 'Farah Books',      'farah@farahbooks.example',     'Karachi',   'SKU-PKG-02', 'Tamper-Evident Packing Tape (24pk)',   'CAT-PKG', 'Packaging Supplies',  'Shipping boxes and fulfillment tape',               '4',    '29.00',          '29.00',          116.00),
    -- Delete anomaly: CUST-08, CAT-CLD, and SKU-CLD-01 appear only in ORD-1009.
    ('demo-stockroom', 10, 'ORD-1009', DATE '2026-04-09', 'completed', 'CUST-08', 'Sana Mir',         'sana@freshcrate.example',      'Lahore',    'SKU-CLD-01', 'Insulated Thermal Tote',               'CAT-CLD', 'Cold Chain',          'Temperature-controlled delivery totes and gel packs',    '8',    '36.00',          '36.00',          288.00),
    ('demo-stockroom', 11, 'ORD-1010', DATE '2026-04-22', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-PRN-01', 'Thermal Label Printer',                'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '3',    '149.00',         '149.00',         447.00),
    ('demo-stockroom', 12, 'ORD-1011', DATE '2026-05-11', 'completed', 'CUST-02', 'Amina Tariq',      'amina@crescentmart.example',   'Lahore',    'SKU-PKG-01', 'Heavy-Duty Corrugated Boxes (50pk)',   'CAT-PKG', 'Packaging Supplies',  'Shipping boxes and fulfillment tape',               '5',    '42.00',          '42.00',          210.00),
    ('demo-stockroom', 13, 'ORD-1012', DATE '2026-05-27', 'completed', 'CUST-03', 'Zainab Textiles',  'zainab@zainabtextiles.example','Faisalabad','SKU-SCN-02', 'Barcode Scanner',                      'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '2',    '89.00',          '89.00',          178.00),
    ('demo-stockroom', 14, 'ORD-1013', DATE '2026-06-14', 'completed', 'CUST-04', 'Omar Pharmacy',    'omar@omarpharmacy.example',    'Islamabad', 'SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '4',    '249.00',         '249.00',         996.00),
    ('demo-stockroom', 15, 'ORD-1014', DATE '2026-06-25', 'refunded',  'CUST-05', 'Nadia Grocers',    'nadia@nadiagrocers.example',   'Lahore',    'SKU-PRN-01', 'Thermal Label Printer',                'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '1',    '149.00',         '149.00',         149.00),
    -- Second 1NF violation: two packaging items combined in one spreadsheet row.
    ('demo-stockroom', 16, 'ORD-1015', DATE '2026-07-08', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-PKG-01, SKU-PKG-02', 'Heavy-Duty Corrugated Boxes (50pk), Tamper-Evident Packing Tape (24pk)', 'CAT-PKG, CAT-PKG', 'Packaging Supplies, Packaging Supplies', 'Shipping boxes and fulfillment tape, Shipping boxes and fulfillment tape', '3, 6', '42.00, 29.00', '42.00, 29.00', 300.00),
    ('demo-stockroom', 17, 'ORD-1016', DATE '2026-07-23', 'completed', 'CUST-06', 'Hassan Auto',      'hassan@hassanauto.example',    'Rawalpindi','SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '2',    '249.00',         '249.00',         498.00),
    ('demo-stockroom', 18, 'ORD-1017', DATE '2026-08-12', 'completed', 'CUST-07', 'Farah Books',      'farah@farahbooks.example',     'Karachi',   'SKU-LBL-02', 'Shipping Label Roll (1000pk)',         'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '12',   '18.00',          '18.00',          216.00),
    ('demo-stockroom', 19, 'ORD-1018', DATE '2026-08-29', 'completed', 'CUST-03', 'Zainab Textiles',  'zainab@zainabtextiles.example','Faisalabad','SKU-PRN-01', 'Thermal Label Printer',                'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '3',    '149.00',         '149.00',         447.00),
    -- Update anomaly: Amina Tariq moved to Karachi, so this row has Karachi while earlier rows still say Lahore.
    ('demo-stockroom', 20, 'ORD-1019', DATE '2026-09-10', 'completed', 'CUST-02', 'Amina Tariq',      'amina@crescentmart.example',   'Karachi',   'SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '5',    '249.00',         '249.00',         1245.00),
    ('demo-stockroom', 21, 'ORD-1019', DATE '2026-09-10', 'completed', 'CUST-02', 'Amina Tariq',      'amina@crescentmart.example',   'Karachi',   'SKU-SCN-02', 'Barcode Scanner',                      'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '5',    '89.00',          '89.00',          445.00),
    ('demo-stockroom', 22, 'ORD-1020', DATE '2026-10-07', 'completed', 'CUST-04', 'Omar Pharmacy',    'omar@omarpharmacy.example',    'Islamabad', 'SKU-LBL-02', 'Shipping Label Roll (1000pk)',         'CAT-LBL', 'Labeling & Printing', 'Thermal printers and shipping labels',                   '15',   '18.00',          '18.00',          270.00),
    ('demo-stockroom', 23, 'ORD-1021', DATE '2026-10-21', 'completed', 'CUST-05', 'Nadia Grocers',    'nadia@nadiagrocers.example',   'Lahore',    'SKU-PKG-01', 'Heavy-Duty Corrugated Boxes (50pk)',   'CAT-PKG', 'Packaging Supplies',  'Shipping boxes and fulfillment tape',               '8',    '42.00',          '42.00',          336.00),
    ('demo-stockroom', 24, 'ORD-1022', DATE '2026-11-12', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-POS-01', 'Wireless POS Terminal',                'CAT-POS', 'POS Hardware',        'Countertop terminals and scanners',                      '6',    '249.00',         '249.00',         1494.00),
    ('demo-stockroom', 25, 'ORD-1022', DATE '2026-11-12', 'completed', 'CUST-01', 'Bilal Hardware',   'bilal@bilalhardware.example',  'Karachi',   'SKU-PKG-02', 'Tamper-Evident Packing Tape (24pk)',   'CAT-PKG', 'Packaging Supplies',  'Shipping boxes and fulfillment tape',               '10',   '29.00',          '29.00',          290.00)
) AS v(
  org_id, row_number, order_id, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_description,
  quantity_raw, unit_price_raw, catalog_price_raw, line_total
)
WHERE NOT EXISTS (
  SELECT 1
  FROM staging.flat_sales existing
  WHERE existing.org_id = v.org_id
    AND existing.row_number = v.row_number
);
