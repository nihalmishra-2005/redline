-- 0043_add_billing_email.sql
-- Billing wants a contact address separate from the login email.

ALTER TABLE customers
  ADD COLUMN billing_email varchar(255) NOT NULL;

CREATE UNIQUE INDEX idx_customers_billing_email
  ON customers (billing_email);

ALTER TABLE invoices
  ADD CONSTRAINT fk_invoices_customer
  FOREIGN KEY (customer_id) REFERENCES customers (id);
