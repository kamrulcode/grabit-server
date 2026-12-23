// Minimal typings for `sslcommerz-lts` (ships no declarations).
// Only the surface the payments module uses is declared; response payloads
// are the gateway's loosely-shaped JSON, hence the index signatures.

declare module 'sslcommerz-lts' {
  export interface SslCommerzInitData {
    total_amount: number;
    currency: string;
    tran_id: string;
    success_url: string;
    fail_url: string;
    cancel_url: string;
    ipn_url?: string;
    shipping_method?: string;
    num_of_item?: number;
    product_name?: string;
    product_category?: string;
    product_profile?: string;
    cus_name?: string;
    cus_email?: string;
    cus_add1?: string;
    cus_city?: string;
    cus_state?: string;
    cus_postcode?: string;
    cus_country?: string;
    cus_phone?: string;
    ship_name?: string;
    ship_add1?: string;
    ship_city?: string;
    ship_state?: string;
    ship_postcode?: string;
    ship_country?: string;
    value_a?: string;
    value_b?: string;
    value_c?: string;
    value_d?: string;
    [key: string]: unknown;
  }

  export interface SslCommerzInitResponse {
    GatewayPageURL?: string;
    redirectGatewayURL?: string;
    [key: string]: unknown;
  }

  export interface SslCommerzValidateResponse {
    status?: string;
    tran_id?: string;
    val_id?: string;
    amount?: string | number;
    currency?: string;
    bank_tran_id?: string;
    card_type?: string;
    [key: string]: unknown;
  }

  export interface SslCommerzRefundResponse {
    status?: string;
    refund_ref_id?: string;
    [key: string]: unknown;
  }

  export default class SSLCommerzPayment {
    constructor(store_id: string, store_password: string, live?: boolean);
    init(data: SslCommerzInitData): Promise<SslCommerzInitResponse>;
    validate(data: { val_id: string }): Promise<SslCommerzValidateResponse>;
    initiateRefund(data: {
      refund_amount: number;
      refund_remarks: string;
      bank_tran_id: string;
      refe_id: string;
    }): Promise<SslCommerzRefundResponse>;
    refundQuery(data: {
      refund_ref_id: string;
    }): Promise<SslCommerzRefundResponse>;
    transactionQueryByTransactionId(data: {
      tran_id: string;
    }): Promise<Record<string, unknown>>;
  }
}
