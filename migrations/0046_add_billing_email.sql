-- 0046_add_billing_email.sql
-- Same change as 0043, written so it can run at 3pm on a Tuesday.

SET lock_timeout = '3s';

ALTER TABLE customers
  ADD COLUMN billing_email varchar(255);

CREATE UNIQUE INDEX CONCURRENTLY idx_customers_billing_email
  ON customers (billing_email);

-- Validated separately in 0047, where a long scan can't hold up a deploy.
ALTER TABLE invoices
  ADD CONSTRAINT fk_invoices_customer
  FOREIGN KEY (customer_id) REFERENCES customers (id)
  NOT VALID;
