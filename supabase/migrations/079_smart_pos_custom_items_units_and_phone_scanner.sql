-- =============================================================================
-- Migration 079: Smart POS Custom Items, Loose Unit Deductions & Phone Scanner
-- Description:
--   1. Adds non-destructive metadata columns on counter_sales & counter_sale_items
--      to persist custom non-inventory items, line units, line discounts, GST/tax,
--      and converted base-unit inventory deductions (e.g., kg <-> g, L <-> ml).
--   2. Updates finalize_counter_sale and cancel_counter_sale_atomic RPCs so:
--      - Custom items (product_id IS NULL) are persisted without deducting stock.
--      - Inventory items deduct/restore exact converted stock_quantity_deducted.
--   3. Adds workspace-isolated ephemeral Phone Scanner pairing tables and secure
--      token-hashed RPCs (pos_scanner_sessions, pos_scanner_events).
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. COUNTER SALE & ITEM SCHEMA EXTENSIONS (NON-DESTRUCTIVE & SELF-CONTAINED)
-- -----------------------------------------------------------------------------
ALTER TABLE public.counter_sales
    ADD COLUMN IF NOT EXISTS branch_id UUID,
    ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50) DEFAULT 'Cash',
    ADD COLUMN IF NOT EXISTS amount_received NUMERIC(15,2),
    ADD COLUMN IF NOT EXISTS balance_amount NUMERIC(15,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS cash_amount NUMERIC(15,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS upi_amount NUMERIC(15,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(100),
    ADD COLUMN IF NOT EXISTS payment_notes TEXT,
    ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0;

ALTER TABLE public.counter_sale_items
    ADD COLUMN IF NOT EXISTS branch_id UUID,
    ADD COLUMN IF NOT EXISTS item_type VARCHAR(20) NOT NULL DEFAULT 'product',
    ADD COLUMN IF NOT EXISTS unit VARCHAR(50) NOT NULL DEFAULT 'Piece',
    ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tax_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS stock_quantity_deducted NUMERIC(15,4),
    ADD COLUMN IF NOT EXISTS buy_price_snapshot NUMERIC(15,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS product_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS part_number VARCHAR(100);

ALTER TABLE IF EXISTS public.stock_movements
    ADD COLUMN IF NOT EXISTS branch_id UUID;

ALTER TABLE IF EXISTS public.daybook_transactions
    ADD COLUMN IF NOT EXISTS branch_id UUID,
    ADD COLUMN IF NOT EXISTS total_amount NUMERIC(15,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS remaining_amount NUMERIC(15,2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'UNPAID';

CREATE TABLE IF NOT EXISTS public.idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    idempotency_key VARCHAR(255) NOT NULL,
    operation_type VARCHAR(100) NOT NULL,
    resource_id UUID,
    response_payload JSONB NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'COMPLETED',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT unique_workspace_idempotency_key UNIQUE (workspace_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.cashbook_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    branch_id UUID,
    entry_number VARCHAR(100),
    transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
    source_type VARCHAR(50) NOT NULL,
    source_id UUID,
    reference_number VARCHAR(100),
    direction VARCHAR(10) NOT NULL,
    amount NUMERIC(15,2) NOT NULL CHECK (amount >= 0),
    payment_method VARCHAR(50) NOT NULL DEFAULT 'Cash',
    party_name VARCHAR(255),
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.counter_sale_items
    ALTER COLUMN product_id DROP NOT NULL;

-- Ensure fractional quantities work seamlessly across stock ledgers
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'counter_sale_items' AND column_name = 'quantity'
    ) THEN
        BEGIN
            ALTER TABLE public.counter_sale_items ALTER COLUMN quantity TYPE NUMERIC(15,4);
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. UPDATED ATOMIC RPC: finalize_counter_sale
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_counter_sale(p_sale JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_workspace_id UUID;
    v_branch_id UUID;
    v_sale_id UUID;
    v_idempotency_key TEXT;
    v_cached_response JSONB;

    v_sale_number TEXT;
    v_invoice_number TEXT;
    v_customer_id UUID;
    v_customer_name TEXT;
    v_phone_number TEXT;
    v_sale_date DATE;
    v_estimate_ref TEXT;
    v_subtotal NUMERIC(15,2);
    v_discount_type TEXT;
    v_discount_val NUMERIC(15,2);
    v_discount_amt NUMERIC(15,2);
    v_tax_amt NUMERIC(15,2);
    v_final_total NUMERIC(15,2);
    v_amount_received NUMERIC(15,2);
    v_balance_amount NUMERIC(15,2);
    v_cash_amt NUMERIC(15,2);
    v_upi_amt NUMERIC(15,2);
    v_payment_method TEXT;
    v_payment_ref TEXT;
    v_payment_notes TEXT;
    v_notes TEXT;
    v_items_json JSONB;

    v_item JSONB;
    v_prod_id UUID;
    v_item_type TEXT;
    v_prod_name TEXT;
    v_part_num TEXT;
    v_unit TEXT;
    v_qty NUMERIC(15,4);
    v_deduct_qty NUMERIC(15,4);
    v_rate NUMERIC(15,2);
    v_line_discount NUMERIC(15,2);
    v_line_tax_pct NUMERIC(6,2);
    v_line_tax_amt NUMERIC(15,2);
    v_buy_price NUMERIC(15,2);
    v_amt NUMERIC(15,2);
    v_cur_stock NUMERIC(15,4);
    v_branch_stock NUMERIC(15,4);

    v_response JSONB;
BEGIN
    -- 1. Workspace Resolution
    v_workspace_id := NULLIF(COALESCE(p_sale->>'workspace_id', p_sale->>'workspaceId', ''), '')::UUID;
    IF v_workspace_id IS NULL THEN
        v_workspace_id := public.current_user_workspace_id();
    END IF;
    IF v_workspace_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Valid workspace context required.';
    END IF;

    -- 2. Idempotency Check
    v_idempotency_key := NULLIF(TRIM(COALESCE(p_sale->>'idempotency_key', p_sale->>'idempotencyKey', '')), '');
    IF v_idempotency_key IS NOT NULL THEN
        SELECT response_payload INTO v_cached_response
        FROM public.idempotency_keys
        WHERE workspace_id = v_workspace_id AND idempotency_key = v_idempotency_key;

        IF v_cached_response IS NOT NULL THEN
            RETURN v_cached_response;
        END IF;
    END IF;

    -- 3. Parse Header Parameters
    v_sale_id := NULLIF(COALESCE(p_sale->>'id', p_sale->>'sale_id', ''), '')::UUID;
    IF v_sale_id IS NULL THEN
        v_sale_id := gen_random_uuid();
    END IF;

    v_branch_id := NULLIF(COALESCE(p_sale->>'branch_id', p_sale->>'branchId', ''), '')::UUID;
    v_customer_id := NULLIF(COALESCE(p_sale->>'customer_id', p_sale->>'customerId', ''), '')::UUID;
    v_sale_number := COALESCE(NULLIF(TRIM(p_sale->>'sale_number'), ''), NULLIF(TRIM(p_sale->>'saleNumber'), ''), 'CS-' || EXTRACT(EPOCH FROM NOW())::BIGINT);
    v_invoice_number := COALESCE(NULLIF(TRIM(p_sale->>'invoice_number'), ''), NULLIF(TRIM(p_sale->>'invoiceNumber'), ''), v_sale_number);
    v_customer_name := COALESCE(NULLIF(TRIM(p_sale->>'customer_name'), ''), NULLIF(TRIM(p_sale->>'customerName'), ''), 'Walk-in Customer');
    v_phone_number := COALESCE(p_sale->>'phone_number', p_sale->>'phoneNumber', '');
    v_sale_date := COALESCE(NULLIF(p_sale->>'sale_date', '')::DATE, NULLIF(p_sale->>'saleDate', '')::DATE, CURRENT_DATE);
    v_estimate_ref := NULLIF(COALESCE(p_sale->>'estimate_reference', p_sale->>'estimateReference', ''), '');

    v_subtotal := COALESCE((p_sale->>'subtotal')::NUMERIC, 0);
    v_discount_type := COALESCE(p_sale->>'discount_type', p_sale->>'discountType', 'fixed');
    v_discount_val := COALESCE((p_sale->>'discount_value')::NUMERIC, (p_sale->>'discountValue')::NUMERIC, 0);
    v_discount_amt := COALESCE((p_sale->>'discount_amount')::NUMERIC, (p_sale->>'discountAmount')::NUMERIC, 0);
    v_tax_amt := COALESCE((p_sale->>'tax_amount')::NUMERIC, (p_sale->>'taxAmount')::NUMERIC, 0);
    v_final_total := COALESCE((p_sale->>'final_total')::NUMERIC, (p_sale->>'finalTotal')::NUMERIC, 0);
    v_payment_method := COALESCE(p_sale->>'payment_method', p_sale->>'paymentMethod', 'Cash');

    IF v_final_total <= 0 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Counter sale final total must be positive.';
    END IF;

    IF v_payment_method IN ('Credit', 'Credit / Udhari', 'Udhari') THEN
        v_amount_received := 0;
        v_balance_amount := v_final_total;
    ELSE
        v_amount_received := COALESCE((p_sale->>'amount_received')::NUMERIC, (p_sale->>'amountReceived')::NUMERIC, v_final_total);
        v_balance_amount := GREATEST(0, ROUND(v_final_total - v_amount_received, 2));
    END IF;

    v_cash_amt := COALESCE((p_sale->>'cash_amount')::NUMERIC, (p_sale->>'cashAmount')::NUMERIC, 0);
    v_upi_amt := COALESCE((p_sale->>'upi_amount')::NUMERIC, (p_sale->>'upiAmount')::NUMERIC, 0);
    v_payment_ref := NULLIF(COALESCE(p_sale->>'payment_reference', p_sale->>'paymentReference', ''), '');
    v_payment_notes := NULLIF(COALESCE(p_sale->>'payment_notes', p_sale->>'paymentNotes', ''), '');
    v_notes := NULLIF(p_sale->>'notes', '');
    v_items_json := p_sale->'items';

    -- 4. Insert Counter Sale Header
    INSERT INTO public.counter_sales (
        id, workspace_id, branch_id, customer_id, sale_number, invoice_number,
        customer_name, phone_number, sale_date, estimate_reference, subtotal,
        discount_type, discount_value, discount_amount, tax_amount, final_total,
        status, payment_method, amount_received, balance_amount, cash_amount,
        upi_amount, payment_reference, payment_notes, notes, created_at
    ) VALUES (
        v_sale_id, v_workspace_id, v_branch_id, v_customer_id, v_sale_number, v_invoice_number,
        v_customer_name, v_phone_number, v_sale_date, v_estimate_ref, v_subtotal,
        v_discount_type, v_discount_val, v_discount_amt, v_tax_amt, v_final_total,
        'COMPLETED'::public.counter_sale_status, v_payment_method, v_amount_received, v_balance_amount, v_cash_amt,
        v_upi_amt, v_payment_ref, v_payment_notes, v_notes, NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
        branch_id = EXCLUDED.branch_id,
        status = EXCLUDED.status,
        subtotal = EXCLUDED.subtotal,
        discount_amount = EXCLUDED.discount_amount,
        tax_amount = EXCLUDED.tax_amount,
        final_total = EXCLUDED.final_total,
        amount_received = EXCLUDED.amount_received,
        balance_amount = EXCLUDED.balance_amount;

    -- 5. Insert Items and Deduct Stock (Inventory Items Only)
    DELETE FROM public.counter_sale_items WHERE counter_sale_id = v_sale_id;

    IF v_items_json IS NOT NULL AND jsonb_array_length(v_items_json) > 0 THEN
        FOR v_item IN SELECT * FROM jsonb_array_elements(v_items_json)
        LOOP
            v_prod_id := NULLIF(COALESCE(v_item->>'productId', v_item->>'product_id', ''), '')::UUID;
            v_item_type := COALESCE(
                NULLIF(COALESCE(v_item->>'itemType', v_item->>'item_type', ''), ''),
                CASE WHEN v_prod_id IS NULL THEN 'custom' ELSE 'product' END
            );
            v_prod_name := COALESCE(
                NULLIF(v_item->>'productName', ''),
                NULLIF(v_item->>'product_name', ''),
                NULLIF(v_item->>'productNameSnapshot', ''),
                NULLIF(v_item->>'product_name_snapshot', ''),
                'Product'
            );
            v_part_num := NULLIF(COALESCE(v_item->>'partNumber', v_item->>'part_number', v_item->>'partNumberSnapshot', v_item->>'part_number_snapshot', ''), '');
            v_unit := COALESCE(NULLIF(v_item->>'unit', ''), 'Piece');
            v_qty := ABS(COALESCE((v_item->>'quantity')::NUMERIC, 1));
            IF v_qty <= 0 THEN
                RAISE EXCEPTION 'VALIDATION_ERROR: Item quantity must be positive for "%".', v_prod_name;
            END IF;

            v_rate := COALESCE((v_item->>'rate')::NUMERIC, 0);
            v_line_discount := GREATEST(0, COALESCE((v_item->>'discountAmount')::NUMERIC, (v_item->>'discount_amount')::NUMERIC, 0));
            v_line_tax_pct := GREATEST(0, COALESCE((v_item->>'taxPercent')::NUMERIC, (v_item->>'tax_percent')::NUMERIC, 0));
            v_line_tax_amt := GREATEST(0, COALESCE((v_item->>'taxAmount')::NUMERIC, (v_item->>'tax_amount')::NUMERIC, 0));
            v_buy_price := COALESCE((v_item->>'buyPriceSnapshot')::NUMERIC, (v_item->>'buy_price_snapshot')::NUMERIC, 0);
            v_amt := COALESCE(
                (v_item->>'amount')::NUMERIC,
                ROUND(GREATEST(0, (v_qty * v_rate) - v_line_discount) + v_line_tax_amt, 2)
            );

            IF v_prod_id IS NULL OR v_item_type = 'custom' THEN
                v_deduct_qty := 0;
            ELSE
                v_deduct_qty := ABS(COALESCE(
                    (v_item->>'stockQuantityDeducted')::NUMERIC,
                    (v_item->>'stock_quantity_deducted')::NUMERIC,
                    v_qty
                ));
            END IF;

            INSERT INTO public.counter_sale_items (
                id, workspace_id, counter_sale_id, product_id, branch_id,
                item_type, product_name_snapshot, part_number_snapshot,
                product_name, part_number, unit, quantity, rate,
                discount_amount, tax_percent, tax_amount, amount,
                buy_price_snapshot, stock_quantity_deducted
            ) VALUES (
                gen_random_uuid(), v_workspace_id, v_sale_id, v_prod_id, v_branch_id,
                v_item_type, v_prod_name, v_part_num,
                v_prod_name, v_part_num, v_unit, v_qty, v_rate,
                v_line_discount, v_line_tax_pct, v_line_tax_amt, v_amt,
                v_buy_price, CASE WHEN v_prod_id IS NOT NULL THEN v_deduct_qty ELSE 0 END
            );

            -- Deduct stock strictly for inventory-backed products using converted base-unit quantity
            IF v_prod_id IS NOT NULL AND v_item_type <> 'custom' AND v_deduct_qty > 0 THEN
                v_cur_stock := NULL;
                BEGIN
                    SELECT current_stock INTO v_cur_stock
                    FROM public.products
                    WHERE id = v_prod_id AND workspace_id = v_workspace_id
                    FOR UPDATE;
                EXCEPTION WHEN undefined_column THEN
                    v_cur_stock := NULL;
                END;

                IF v_branch_id IS NOT NULL AND to_regclass('public.branch_inventory') IS NOT NULL THEN
                    v_branch_stock := NULL;
                    SELECT current_stock INTO v_branch_stock
                    FROM public.branch_inventory
                    WHERE workspace_id = v_workspace_id
                      AND branch_id = v_branch_id
                      AND product_id = v_prod_id
                    FOR UPDATE;

                    IF v_branch_stock IS NOT NULL THEN
                        IF v_branch_stock < v_deduct_qty THEN
                            RAISE EXCEPTION 'INSUFFICIENT_STOCK: Insufficient branch stock for product "%" (Available: %, Requested: %)',
                                v_prod_name, v_branch_stock, v_deduct_qty;
                        END IF;

                        UPDATE public.branch_inventory
                        SET current_stock = current_stock - v_deduct_qty,
                            updated_at = NOW()
                        WHERE workspace_id = v_workspace_id
                          AND branch_id = v_branch_id
                          AND product_id = v_prod_id;
                    END IF;
                END IF;

                IF v_cur_stock IS NOT NULL THEN
                    IF v_cur_stock < v_deduct_qty THEN
                        RAISE EXCEPTION 'INSUFFICIENT_STOCK: Insufficient stock for product "%" (Available: %, Requested: %)',
                            v_prod_name, v_cur_stock, v_deduct_qty;
                    END IF;

                    UPDATE public.products
                    SET current_stock = current_stock - v_deduct_qty,
                        updated_at = NOW()
                    WHERE id = v_prod_id;
                END IF;

                INSERT INTO public.stock_movements (
                    id, workspace_id, branch_id, product_id, type, quantity,
                    reference_id, reference_type, notes, movement_date, created_at
                ) VALUES (
                    gen_random_uuid(), v_workspace_id, v_branch_id, v_prod_id, 'SALE'::public.stock_movement_type, -v_deduct_qty,
                    v_invoice_number, 'COUNTER_SALE', 'Counter Sale #' || v_invoice_number || ' (' || v_qty || ' ' || v_unit || ')', v_sale_date, NOW()
                );
            END IF;
        END LOOP;
    END IF;

    -- 6. Daybook Transaction for COUNTER_SALE
    DELETE FROM public.daybook_transactions
    WHERE workspace_id = v_workspace_id AND reference_type = 'COUNTER_SALE' AND reference_id = v_sale_id::TEXT;

    INSERT INTO public.daybook_transactions (
        id, workspace_id, branch_id, transaction_code, transaction_date,
        transaction_type, direction, amount, total_amount, remaining_amount,
        payment_status, payment_mode, party_type, party_id, party_name,
        reference_type, reference_id, reference_number, description,
        status, created_at, updated_at
    ) VALUES (
        gen_random_uuid(), v_workspace_id, v_branch_id, 'CS-' || v_invoice_number, v_sale_date,
        'SALE', 'IN', v_amount_received, v_final_total, v_balance_amount,
        CASE WHEN v_balance_amount <= 0.01 THEN 'PAID' WHEN v_amount_received > 0 THEN 'PARTIALLY PAID' ELSE 'UNPAID' END,
        v_payment_method, 'customer', v_customer_id, v_customer_name,
        'COUNTER_SALE', v_sale_id::TEXT, v_invoice_number, 'Counter Sale #' || v_invoice_number,
        'COMPLETED', NOW(), NOW()
    );

    -- 7. Cashbook Inflow (if payment collected)
    IF v_amount_received > 0 AND v_payment_method NOT IN ('Credit', 'Credit / Udhari', 'Udhari') THEN
        INSERT INTO public.cashbook_entries (
            id, workspace_id, branch_id, entry_number, transaction_date,
            source_type, source_id, reference_number, direction,
            amount, payment_method, party_name, description, created_at, updated_at
        ) VALUES (
            gen_random_uuid(), v_workspace_id, v_branch_id, 'CB-' || v_invoice_number, v_sale_date,
            'COUNTER_SALE', v_sale_id, v_invoice_number, 'IN',
            v_amount_received, v_payment_method, v_customer_name, 'Counter sale payment #' || v_invoice_number,
            NOW(), NOW()
        );
    END IF;

    -- 8. Udhari Record if balance > 0
    IF v_balance_amount > 0.01 AND v_customer_id IS NOT NULL THEN
        INSERT INTO public.udhari_records (
            id, workspace_id, customer_id, udhari_code, customer_name_snapshot,
            phone_snapshot, original_amount, total_received, outstanding_amount,
            due_date, status, notes, created_at, updated_at
        ) VALUES (
            gen_random_uuid(), v_workspace_id, v_customer_id, 'UDH-' || v_invoice_number,
            v_customer_name, v_phone_number, v_final_total, v_amount_received, v_balance_amount,
            v_sale_date + 15, CASE WHEN v_amount_received > 0 THEN 'PARTIALLY PAID'::public.udhari_status ELSE 'UNPAID'::public.udhari_status END,
            'Receivable for Counter Sale #' || v_invoice_number, NOW(), NOW()
        )
        ON CONFLICT (workspace_id, udhari_code) DO UPDATE SET
            total_received = EXCLUDED.total_received,
            outstanding_amount = EXCLUDED.outstanding_amount,
            status = EXCLUDED.status,
            updated_at = NOW();
    END IF;

    -- 9. Response Payload
    v_response := jsonb_build_object(
        'success', true,
        'sale_id', v_sale_id,
        'sale_number', v_sale_number,
        'invoice_number', v_invoice_number,
        'tax_amount', v_tax_amt,
        'final_total', v_final_total,
        'amount_received', v_amount_received,
        'balance_amount', v_balance_amount,
        'data', jsonb_build_object(
            'id', v_sale_id,
            'saleNumber', v_sale_number,
            'invoiceNumber', v_invoice_number,
            'taxAmount', v_tax_amt,
            'finalTotal', v_final_total,
            'amountReceived', v_amount_received,
            'balanceAmount', v_balance_amount,
            'status', 'COMPLETED'
        )
    );

    IF v_idempotency_key IS NOT NULL THEN
        INSERT INTO public.idempotency_keys (
            workspace_id, idempotency_key, operation_type, resource_id, response_payload, status
        ) VALUES (
            v_workspace_id, v_idempotency_key, 'COUNTER_SALE', v_sale_id, v_response, 'COMPLETED'
        )
        ON CONFLICT (workspace_id, idempotency_key) DO NOTHING;
    END IF;

    RETURN v_response;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. UPDATED ATOMIC RPC: cancel_counter_sale_atomic (Converted Base Units)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_counter_sale_atomic(p_sale_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_workspace_id UUID;
    v_sale RECORD;
    v_item RECORD;
    v_receipt RECORD;
    v_user_id UUID;
    v_restore_qty NUMERIC(15,4);
BEGIN
    v_workspace_id := public.current_user_workspace_id();
    IF v_workspace_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: User is not associated with an active workspace.';
    END IF;
    v_user_id := auth.uid();

    SELECT * INTO v_sale
    FROM public.counter_sales
    WHERE id = p_sale_id AND workspace_id = v_workspace_id
    FOR UPDATE;

    IF v_sale.id IS NULL THEN
        RAISE EXCEPTION 'NOT_FOUND: Counter Sale % does not exist.', p_sale_id;
    END IF;

    IF v_sale.status = 'CANCELLED' THEN
        RETURN jsonb_build_object('success', true, 'message', 'Sale is already cancelled.');
    END IF;

    FOR v_item IN
        SELECT product_id, quantity, stock_quantity_deducted, item_type, product_name_snapshot, branch_id
        FROM public.counter_sale_items
        WHERE counter_sale_id = p_sale_id AND workspace_id = v_workspace_id
    LOOP
        v_restore_qty := COALESCE(v_item.stock_quantity_deducted, v_item.quantity, 0);
        IF v_item.product_id IS NOT NULL AND COALESCE(v_item.item_type, 'product') <> 'custom' AND v_restore_qty > 0 THEN
            BEGIN
                UPDATE public.products
                SET current_stock = COALESCE(current_stock, 0) + v_restore_qty,
                    updated_at = NOW()
                WHERE id = v_item.product_id AND workspace_id = v_workspace_id;
            EXCEPTION WHEN undefined_column THEN
                NULL;
            END;

            IF v_sale.branch_id IS NOT NULL THEN
                BEGIN
                    UPDATE public.branch_inventory
                    SET current_stock = current_stock + v_restore_qty,
                        updated_at = NOW()
                    WHERE workspace_id = v_workspace_id
                      AND branch_id = v_sale.branch_id
                      AND product_id = v_item.product_id;
                EXCEPTION WHEN OTHERS THEN
                    NULL;
                END;
            END IF;

            SELECT id INTO v_receipt
            FROM public.stock_receipts
            WHERE product_id = v_item.product_id AND workspace_id = v_workspace_id
            ORDER BY received_date DESC, created_at DESC
            LIMIT 1;

            IF v_receipt.id IS NOT NULL THEN
                UPDATE public.stock_receipts
                SET quantity_remaining = quantity_remaining + v_restore_qty,
                    updated_at = NOW()
                WHERE id = v_receipt.id;
            END IF;

            INSERT INTO public.stock_movements (
                workspace_id, branch_id, product_id, type, quantity, movement_date,
                reference_id, reference_type, notes, created_by
            ) VALUES (
                v_workspace_id, v_sale.branch_id, v_item.product_id, 'RETURN', v_restore_qty, CURRENT_DATE,
                v_sale.id::TEXT, 'COUNTER_SALE_CANCEL', 'Reversal of Counter Sale #' || v_sale.invoice_number, v_user_id
            );
        END IF;
    END LOOP;

    UPDATE public.counter_sales
    SET status = 'CANCELLED',
        updated_at = NOW()
    WHERE id = p_sale_id AND workspace_id = v_workspace_id;

    DELETE FROM public.payments
    WHERE workspace_id = v_workspace_id AND counter_sale_id = p_sale_id;

    UPDATE public.udhari_records
    SET status = 'PAID',
        outstanding_amount = 0,
        notes = '[CANCELLED COUNTER SALE] ' || COALESCE(notes, ''),
        updated_at = NOW()
    WHERE workspace_id = v_workspace_id AND udhari_code = 'UDH-' || v_sale.invoice_number;

    DELETE FROM public.daybook_transactions
    WHERE workspace_id = v_workspace_id AND reference_type = 'COUNTER_SALE' AND reference_id = p_sale_id::TEXT;

    DELETE FROM public.cashbook_entries
    WHERE workspace_id = v_workspace_id AND source_type = 'COUNTER_SALE' AND source_id = p_sale_id;

    RETURN jsonb_build_object('success', true, 'sale_id', p_sale_id, 'status', 'CANCELLED');
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. REMOTE PHONE BARCODE SCANNER PAIRING & EVENT RELAY
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pos_scanner_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    branch_id UUID,
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    token_hash TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'connected', 'disconnected', 'expired')),
    device_label TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    connected_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    disconnected_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pos_scanner_sessions_workspace_active
    ON public.pos_scanner_sessions (workspace_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS public.pos_scanner_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES public.pos_scanner_sessions(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    barcode VARCHAR(128) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processed', 'ignored')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pos_scanner_events_session_created
    ON public.pos_scanner_events (session_id, created_at ASC);

ALTER TABLE public.pos_scanner_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_scanner_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pos_scanner_sessions_workspace_select ON public.pos_scanner_sessions;
CREATE POLICY pos_scanner_sessions_workspace_select
    ON public.pos_scanner_sessions
    FOR SELECT
    TO authenticated
    USING (workspace_id = public.current_user_workspace_id());

DROP POLICY IF EXISTS pos_scanner_sessions_workspace_update ON public.pos_scanner_sessions;
CREATE POLICY pos_scanner_sessions_workspace_update
    ON public.pos_scanner_sessions
    FOR UPDATE
    TO authenticated
    USING (workspace_id = public.current_user_workspace_id())
    WITH CHECK (workspace_id = public.current_user_workspace_id());

DROP POLICY IF EXISTS pos_scanner_events_workspace_select ON public.pos_scanner_events;
CREATE POLICY pos_scanner_events_workspace_select
    ON public.pos_scanner_events
    FOR SELECT
    TO authenticated
    USING (workspace_id = public.current_user_workspace_id());

DROP POLICY IF EXISTS pos_scanner_events_workspace_update ON public.pos_scanner_events;
CREATE POLICY pos_scanner_events_workspace_update
    ON public.pos_scanner_events
    FOR UPDATE
    TO authenticated
    USING (workspace_id = public.current_user_workspace_id())
    WITH CHECK (workspace_id = public.current_user_workspace_id());

ALTER TABLE public.pos_scanner_sessions REPLICA IDENTITY FULL;
ALTER TABLE public.pos_scanner_events REPLICA IDENTITY FULL;

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.pos_scanner_sessions;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$
BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.pos_scanner_events;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Desktop creates a temporary, hashed pairing session (returns plaintext token once to display as QR)
CREATE OR REPLACE FUNCTION public.create_pos_scanner_session(
    p_branch_id UUID DEFAULT NULL,
    p_ttl_minutes INT DEFAULT 15
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_workspace_id UUID;
    v_user_id UUID;
    v_token TEXT;
    v_token_hash TEXT;
    v_session_id UUID;
    v_expires_at TIMESTAMPTZ;
    v_ttl INT;
BEGIN
    v_workspace_id := public.current_user_workspace_id();
    v_user_id := auth.uid();
    IF v_workspace_id IS NULL OR v_user_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Sign in required to create scanner session.';
    END IF;

    v_ttl := LEAST(GREATEST(COALESCE(p_ttl_minutes, 15), 2), 60);
    v_expires_at := NOW() + make_interval(mins => v_ttl);
    v_token := encode(gen_random_bytes(24), 'hex');
    v_token_hash := encode(digest(v_token, 'sha256'), 'hex');

    -- Expire stale sessions from the same operator
    UPDATE public.pos_scanner_sessions
    SET status = 'expired'
    WHERE workspace_id = v_workspace_id
      AND created_by = v_user_id
      AND status IN ('waiting', 'connected')
      AND expires_at <= NOW();

    INSERT INTO public.pos_scanner_sessions (
        workspace_id, branch_id, created_by, token_hash, status, expires_at
    ) VALUES (
        v_workspace_id, p_branch_id, v_user_id, v_token_hash, 'waiting', v_expires_at
    )
    RETURNING id INTO v_session_id;

    RETURN jsonb_build_object(
        'session_id', v_session_id,
        'token', v_token,
        'status', 'waiting',
        'expires_at', v_expires_at
    );
END;
$$;

-- Smartphone calls this with session_id & ephemeral token from QR; zero catalog/user data exposed
CREATE OR REPLACE FUNCTION public.validate_and_pair_pos_scanner(
    p_session_id UUID,
    p_token TEXT,
    p_device_label TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_sess RECORD;
    v_hash TEXT;
BEGIN
    IF p_session_id IS NULL OR NULLIF(TRIM(COALESCE(p_token, '')), '') IS NULL THEN
        RETURN jsonb_build_object('valid', false, 'status', 'invalid', 'message', 'Invalid pairing QR code.');
    END IF;

    SELECT * INTO v_sess
    FROM public.pos_scanner_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF v_sess.id IS NULL THEN
        RETURN jsonb_build_object('valid', false, 'status', 'invalid', 'message', 'Pairing session not found.');
    END IF;

    v_hash := encode(digest(TRIM(p_token), 'sha256'), 'hex');
    IF v_sess.token_hash <> v_hash THEN
        RETURN jsonb_build_object('valid', false, 'status', 'invalid', 'message', 'Unauthorized scanner token.');
    END IF;

    IF v_sess.status = 'disconnected' THEN
        RETURN jsonb_build_object('valid', false, 'status', 'disconnected', 'message', 'Scanner session was disconnected from POS.');
    END IF;

    IF v_sess.expires_at <= NOW() OR v_sess.status = 'expired' THEN
        UPDATE public.pos_scanner_sessions SET status = 'expired' WHERE id = v_sess.id;
        RETURN jsonb_build_object('valid', false, 'status', 'expired', 'message', 'Pairing session expired. Generate a new QR code on POS.');
    END IF;

    UPDATE public.pos_scanner_sessions
    SET status = 'connected',
        connected_at = COALESCE(connected_at, NOW()),
        last_seen_at = NOW(),
        device_label = COALESCE(NULLIF(TRIM(p_device_label), ''), device_label, 'Smartphone Scanner')
    WHERE id = v_sess.id;

    RETURN jsonb_build_object(
        'valid', true,
        'status', 'connected',
        'expires_at', v_sess.expires_at
    );
END;
$$;

-- Smartphone posts decoded barcode strictly using validated ephemeral session token
CREATE OR REPLACE FUNCTION public.submit_pos_scanner_barcode(
    p_session_id UUID,
    p_token TEXT,
    p_barcode TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_sess RECORD;
    v_hash TEXT;
    v_code TEXT;
    v_event_id UUID;
BEGIN
    v_code := TRIM(COALESCE(p_barcode, ''));
    IF v_code = '' THEN
        RETURN jsonb_build_object('accepted', false, 'status', 'invalid', 'message', 'Barcode is empty.');
    END IF;

    SELECT * INTO v_sess
    FROM public.pos_scanner_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF v_sess.id IS NULL THEN
        RETURN jsonb_build_object('accepted', false, 'status', 'invalid', 'message', 'Pairing session not found.');
    END IF;

    v_hash := encode(digest(TRIM(COALESCE(p_token, '')), 'sha256'), 'hex');
    IF v_sess.token_hash <> v_hash THEN
        RETURN jsonb_build_object('accepted', false, 'status', 'unauthorized', 'message', 'Unauthorized scanner token.');
    END IF;

    IF v_sess.status = 'disconnected' THEN
        RETURN jsonb_build_object('accepted', false, 'status', 'disconnected', 'message', 'Session disconnected by POS.');
    END IF;

    IF v_sess.expires_at <= NOW() OR v_sess.status = 'expired' THEN
        UPDATE public.pos_scanner_sessions SET status = 'expired' WHERE id = v_sess.id;
        RETURN jsonb_build_object('accepted', false, 'status', 'expired', 'message', 'Pairing session expired.');
    END IF;

    UPDATE public.pos_scanner_sessions
    SET status = 'connected',
        connected_at = COALESCE(connected_at, NOW()),
        last_seen_at = NOW()
    WHERE id = v_sess.id;

    INSERT INTO public.pos_scanner_events (
        session_id, workspace_id, barcode, status
    ) VALUES (
        v_sess.id, v_sess.workspace_id, LEFT(v_code, 128), 'pending'
    )
    RETURNING id INTO v_event_id;

    RETURN jsonb_build_object(
        'accepted', true,
        'status', 'connected',
        'event_id', v_event_id,
        'barcode', v_code
    );
END;
$$;

-- Either desktop workspace owner OR authenticated pairing token can cleanly disconnect the session
CREATE OR REPLACE FUNCTION public.disconnect_pos_scanner_session(
    p_session_id UUID,
    p_token TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_sess RECORD;
    v_workspace_id UUID;
    v_hash TEXT;
BEGIN
    SELECT * INTO v_sess
    FROM public.pos_scanner_sessions
    WHERE id = p_session_id
    FOR UPDATE;

    IF v_sess.id IS NULL THEN
        RETURN jsonb_build_object('success', true, 'status', 'disconnected');
    END IF;

    v_workspace_id := public.current_user_workspace_id();
    IF v_workspace_id IS NOT NULL AND v_sess.workspace_id = v_workspace_id THEN
        -- Authorized by desktop operator workspace
        NULL;
    ELSIF NULLIF(TRIM(COALESCE(p_token, '')), '') IS NOT NULL THEN
        v_hash := encode(digest(TRIM(p_token), 'sha256'), 'hex');
        IF v_sess.token_hash <> v_hash THEN
            RAISE EXCEPTION 'UNAUTHORIZED: Invalid token for disconnecting scanner session.';
        END IF;
    ELSE
        RAISE EXCEPTION 'UNAUTHORIZED: Valid workspace or pairing token required.';
    END IF;

    UPDATE public.pos_scanner_sessions
    SET status = 'disconnected',
        disconnected_at = NOW()
    WHERE id = v_sess.id;

    RETURN jsonb_build_object('success', true, 'status', 'disconnected');
END;
$$;

GRANT EXECUTE ON FUNCTION public.finalize_counter_sale(JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_counter_sale_atomic(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_pos_scanner_session(UUID, INT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.validate_and_pair_pos_scanner(UUID, TEXT, TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_pos_scanner_barcode(UUID, TEXT, TEXT) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.disconnect_pos_scanner_session(UUID, TEXT) TO anon, authenticated, service_role;

GRANT SELECT, UPDATE ON public.pos_scanner_sessions TO authenticated, service_role;
GRANT SELECT, UPDATE ON public.pos_scanner_events TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
