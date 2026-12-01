-- =============================================================================
-- Migration 080: Server-Side POS RBAC Price Override Enforcement & Validation
-- Description:
--   1. Adds vistaar_unit_conversion_factor(TEXT, TEXT) SQL helper matching client
--      bi-directional retail conversions (kg <-> g, L <-> ml, dozen <-> piece).
--   2. Upgrades finalize_counter_sale(JSONB) to:
--      - Enforce RBAC for transaction-specific selling price overrides on catalog
--        items (owner/admin/manager only; employee/staff overrides rejected).
--      - Validate line amounts, discounts, GST/tax, and final totals server-side.
--      - Preserve custom items (zero inventory deduction), loose fractional unit
--        stock deductions, Daybook, Cashbook, Udhari, and idempotency guarantees.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.vistaar_unit_conversion_factor(
    p_from_unit TEXT,
    p_to_unit TEXT
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_from TEXT := LOWER(REPLACE(TRIM(COALESCE(p_from_unit, '')), '.', ''));
    v_to TEXT := LOWER(REPLACE(TRIM(COALESCE(p_to_unit, '')), '.', ''));
    v_from_family TEXT;
    v_to_family TEXT;
    v_from_anchor NUMERIC;
    v_to_anchor NUMERIC;
BEGIN
    IF v_from = '' OR v_to = '' OR v_from = v_to THEN
        RETURN 1;
    END IF;

    CASE v_from
        WHEN 'mg', 'milligram', 'milligrams' THEN v_from_family := 'mass'; v_from_anchor := 0.001;
        WHEN 'g', 'gm', 'gms', 'gram', 'grams' THEN v_from_family := 'mass'; v_from_anchor := 1;
        WHEN 'kg', 'kgs', 'kilogram', 'kilograms' THEN v_from_family := 'mass'; v_from_anchor := 1000;
        WHEN 'quintal' THEN v_from_family := 'mass'; v_from_anchor := 100000;
        WHEN 'ton' THEN v_from_family := 'mass'; v_from_anchor := 1000000;
        WHEN 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres' THEN v_from_family := 'volume'; v_from_anchor := 1;
        WHEN 'l', 'ltr', 'ltrs', 'liter', 'liters', 'litre', 'litres' THEN v_from_family := 'volume'; v_from_anchor := 1000;
        WHEN 'cm' THEN v_from_family := 'length'; v_from_anchor := 1;
        WHEN 'm', 'meter', 'meters', 'metre', 'metres' THEN v_from_family := 'length'; v_from_anchor := 100;
        WHEN 'ft', 'feet', 'foot' THEN v_from_family := 'length'; v_from_anchor := 30.48;
        WHEN 'pcs', 'pc', 'piece', 'pieces', 'unit', 'units', 'nos', 'no' THEN v_from_family := 'count'; v_from_anchor := 1;
        WHEN 'dozen', 'dz' THEN v_from_family := 'count'; v_from_anchor := 12;
        ELSE RETURN NULL;
    END CASE;

    CASE v_to
        WHEN 'mg', 'milligram', 'milligrams' THEN v_to_family := 'mass'; v_to_anchor := 0.001;
        WHEN 'g', 'gm', 'gms', 'gram', 'grams' THEN v_to_family := 'mass'; v_to_anchor := 1;
        WHEN 'kg', 'kgs', 'kilogram', 'kilograms' THEN v_to_family := 'mass'; v_to_anchor := 1000;
        WHEN 'quintal' THEN v_to_family := 'mass'; v_to_anchor := 100000;
        WHEN 'ton' THEN v_to_family := 'mass'; v_to_anchor := 1000000;
        WHEN 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres' THEN v_to_family := 'volume'; v_to_anchor := 1;
        WHEN 'l', 'ltr', 'ltrs', 'liter', 'liters', 'litre', 'litres' THEN v_to_family := 'volume'; v_to_anchor := 1000;
        WHEN 'cm' THEN v_to_family := 'length'; v_to_anchor := 1;
        WHEN 'm', 'meter', 'meters', 'metre', 'metres' THEN v_to_family := 'length'; v_to_anchor := 100;
        WHEN 'ft', 'feet', 'foot' THEN v_to_family := 'length'; v_to_anchor := 30.48;
        WHEN 'pcs', 'pc', 'piece', 'pieces', 'unit', 'units', 'nos', 'no' THEN v_to_family := 'count'; v_to_anchor := 1;
        WHEN 'dozen', 'dz' THEN v_to_family := 'count'; v_to_anchor := 12;
        ELSE RETURN NULL;
    END CASE;

    IF v_from_family <> v_to_family THEN
        RETURN NULL;
    END IF;

    RETURN v_from_anchor / v_to_anchor;
END;
$$;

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
    v_caller_uid UUID;
    v_caller_role TEXT;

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

    v_catalog_price NUMERIC(15,2);
    v_catalog_unit TEXT;
    v_conv_factor NUMERIC;
    v_expected_rate NUMERIC(15,2);

    v_calc_subtotal NUMERIC(15,2) := 0;
    v_calc_line_discount NUMERIC(15,2) := 0;
    v_calc_tax_total NUMERIC(15,2) := 0;
    v_line_gross NUMERIC(15,2);
    v_line_net NUMERIC(15,2);
    v_expected_final NUMERIC(15,2);

    v_response JSONB;
BEGIN
    -- 1. Workspace & Caller Resolution
    v_workspace_id := NULLIF(COALESCE(p_sale->>'workspace_id', p_sale->>'workspaceId', ''), '')::UUID;
    IF v_workspace_id IS NULL THEN
        v_workspace_id := public.current_user_workspace_id();
    END IF;
    IF v_workspace_id IS NULL THEN
        RAISE EXCEPTION 'UNAUTHORIZED: Valid workspace context required.';
    END IF;

    v_caller_uid := auth.uid();
    IF v_caller_uid IS NOT NULL THEN
        SELECT role::TEXT INTO v_caller_role
        FROM public.profiles
        WHERE id = v_caller_uid
          AND workspace_id = v_workspace_id
          AND status = 'Active'
        LIMIT 1;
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
    v_discount_val := GREATEST(0, COALESCE((p_sale->>'discount_value')::NUMERIC, (p_sale->>'discountValue')::NUMERIC, 0));
    v_discount_amt := GREATEST(0, COALESCE((p_sale->>'discount_amount')::NUMERIC, (p_sale->>'discountAmount')::NUMERIC, 0));
    v_tax_amt := GREATEST(0, COALESCE((p_sale->>'tax_amount')::NUMERIC, (p_sale->>'taxAmount')::NUMERIC, 0));
    v_final_total := COALESCE((p_sale->>'final_total')::NUMERIC, (p_sale->>'finalTotal')::NUMERIC, 0);
    v_payment_method := COALESCE(p_sale->>'payment_method', p_sale->>'paymentMethod', 'Cash');
    v_items_json := p_sale->'items';

    IF v_items_json IS NULL OR jsonb_array_length(v_items_json) = 0 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Counter sale must include at least one line item.';
    END IF;

    IF v_final_total <= 0 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Counter sale final total must be positive.';
    END IF;

    -- Server-side pass over items to validate quantities, pricing permissions & financial totals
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
        v_unit := COALESCE(NULLIF(v_item->>'unit', ''), 'Piece');
        v_qty := COALESCE((v_item->>'quantity')::NUMERIC, 0);
        v_rate := COALESCE((v_item->>'rate')::NUMERIC, -1);
        v_line_discount := COALESCE((v_item->>'discountAmount')::NUMERIC, (v_item->>'discount_amount')::NUMERIC, 0);
        v_line_tax_pct := COALESCE((v_item->>'taxPercent')::NUMERIC, (v_item->>'tax_percent')::NUMERIC, 0);

        IF v_qty <= 0 THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Quantity must be greater than zero for "%".', v_prod_name;
        END IF;
        IF v_rate < 0 THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Selling price cannot be negative for "%".', v_prod_name;
        END IF;
        IF v_line_discount < 0 OR v_line_tax_pct < 0 OR v_line_tax_pct > 100 THEN
            RAISE EXCEPTION 'VALIDATION_ERROR: Invalid discount or tax percentage for "%".', v_prod_name;
        END IF;

        IF v_prod_id IS NOT NULL AND v_item_type <> 'custom' THEN
            SELECT selling_price, unit INTO v_catalog_price, v_catalog_unit
            FROM public.products
            WHERE id = v_prod_id AND workspace_id = v_workspace_id;

            IF v_catalog_price IS NOT NULL THEN
                v_conv_factor := COALESCE(public.vistaar_unit_conversion_factor(v_unit, v_catalog_unit), 1);
                v_expected_rate := ROUND(v_catalog_price * v_conv_factor, 2);
                IF ABS(v_rate - v_expected_rate) > 1.00 THEN
                    IF v_caller_role IS NOT NULL AND LOWER(v_caller_role) NOT IN ('owner', 'admin', 'manager') THEN
                        RAISE EXCEPTION 'FORBIDDEN: Only owner, admin, or manager may override catalog selling prices.';
                    END IF;
                END IF;
            END IF;
        END IF;

        v_line_gross := ROUND(v_qty * v_rate, 2);
        v_line_net := GREATEST(0, v_line_gross - v_line_discount);
        v_line_tax_amt := ROUND((v_line_net * v_line_tax_pct) / 100, 2);

        v_calc_subtotal := v_calc_subtotal + v_line_gross;
        v_calc_line_discount := v_calc_line_discount + v_line_discount;
        v_calc_tax_total := v_calc_tax_total + v_line_tax_amt;
    END LOOP;

    IF v_discount_amt > v_calc_subtotal + 0.01 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Discount amount (%) cannot exceed subtotal (%).', v_discount_amt, v_calc_subtotal;
    END IF;

    v_expected_final := GREATEST(0, ROUND(v_calc_subtotal - v_discount_amt + v_calc_tax_total, 2));
    IF ABS(v_final_total - v_expected_final) > GREATEST(2.00, v_calc_subtotal * 0.01) THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: Final total (%) does not match server-calculated amount (%).', v_final_total, v_expected_final;
    END IF;

    IF v_payment_method IN ('Credit', 'Credit / Udhari', 'Udhari') THEN
        v_amount_received := 0;
        v_balance_amount := v_final_total;
    ELSE
        v_amount_received := GREATEST(0, COALESCE((p_sale->>'amount_received')::NUMERIC, (p_sale->>'amountReceived')::NUMERIC, v_final_total));
        v_balance_amount := GREATEST(0, ROUND(v_final_total - v_amount_received, 2));
    END IF;

    v_cash_amt := COALESCE((p_sale->>'cash_amount')::NUMERIC, (p_sale->>'cashAmount')::NUMERIC, 0);
    v_upi_amt := COALESCE((p_sale->>'upi_amount')::NUMERIC, (p_sale->>'upiAmount')::NUMERIC, 0);
    v_payment_ref := NULLIF(COALESCE(p_sale->>'payment_reference', p_sale->>'paymentReference', ''), '');
    v_payment_notes := NULLIF(COALESCE(p_sale->>'payment_notes', p_sale->>'paymentNotes', ''), '');
    v_notes := NULLIF(p_sale->>'notes', '');

    -- 4. Insert Counter Sale Header
    INSERT INTO public.counter_sales (
        id, workspace_id, branch_id, customer_id, sale_number, invoice_number,
        customer_name, phone_number, sale_date, estimate_reference, subtotal,
        discount_type, discount_value, discount_amount, tax_amount, final_total,
        status, payment_method, amount_received, balance_amount, cash_amount,
        upi_amount, payment_reference, payment_notes, notes, created_at
    ) VALUES (
        v_sale_id, v_workspace_id, v_branch_id, v_customer_id, v_sale_number, v_invoice_number,
        v_customer_name, v_phone_number, v_sale_date, v_estimate_ref, v_calc_subtotal,
        v_discount_type, v_discount_val, v_discount_amt, v_calc_tax_total, v_final_total,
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
        v_rate := COALESCE((v_item->>'rate')::NUMERIC, 0);
        v_line_discount := GREATEST(0, COALESCE((v_item->>'discountAmount')::NUMERIC, (v_item->>'discount_amount')::NUMERIC, 0));
        v_line_tax_pct := GREATEST(0, COALESCE((v_item->>'taxPercent')::NUMERIC, (v_item->>'tax_percent')::NUMERIC, 0));
        v_line_net := GREATEST(0, ROUND(v_qty * v_rate, 2) - v_line_discount);
        v_line_tax_amt := ROUND((v_line_net * v_line_tax_pct) / 100, 2);
        v_buy_price := COALESCE((v_item->>'buyPriceSnapshot')::NUMERIC, (v_item->>'buy_price_snapshot')::NUMERIC, 0);
        v_amt := ROUND(v_line_net + v_line_tax_amt, 2);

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
            v_buy_price, CASE WHEN v_prod_id IS NOT NULL AND v_item_type <> 'custom' THEN v_deduct_qty ELSE 0 END
        );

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
        'tax_amount', v_calc_tax_total,
        'final_total', v_final_total,
        'amount_received', v_amount_received,
        'balance_amount', v_balance_amount,
        'data', jsonb_build_object(
            'id', v_sale_id,
            'saleNumber', v_sale_number,
            'invoiceNumber', v_invoice_number,
            'taxAmount', v_calc_tax_total,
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

GRANT EXECUTE ON FUNCTION public.vistaar_unit_conversion_factor(TEXT, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finalize_counter_sale(JSONB) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
