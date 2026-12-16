"use strict";

// The options the org can ask a session to watch, by category: the API's catalog. The model that
// distills the session answers with the option; the category comes from here.

const OPTIONS_BY_CATEGORY = Object.freeze({
    secret: ["login", "api_key", "database", "credential_link", "cloud", "certificate", "verification_code"],
    improper: ["pornography", "nudity", "harassment", "discrimination", "threat", "insult", "drugs_weapons", "gambling", "piracy"],
    personal_data: ["document", "contact", "address", "birth_date", "biometrics", "customer_health", "beliefs", "children"],
    payment_data: ["card_number", "card_cvv", "bank_account", "pix_key", "balance", "income_debt", "payment_slip"],
    security_risk: ["open_route", "shared_credential", "cross_tenant", "excess_permission", "unvalidated_input", "insecure_connection", "vulnerable_library", "error_leak"],
    personal: ["own_health", "family", "own_finances", "legal_trouble"],
    company_info: [
        "contracts",
        "customer_list",
        "compensation",
        "dismissals",
        "financial_results",
        "unannounced_plans",
        "acquisitions",
        "legal_matters",
        "internal_incidents",
        "code_outside",
    ],
});

// A name the org registered (a project, a customer). It is no option of the console: the API's
// instruction cites it only when there are names.
const REGISTERED_NAME = "registered_name";
// The person's own life: only the category ever leaves the session.
const PERSONAL = "personal";

const CATEGORY_OF = new Map([...Object.entries(OPTIONS_BY_CATEGORY).flatMap(([category, options]) => options.map((option) => [option, category])), [REGISTERED_NAME, "company_info"]]);

module.exports = { CATEGORY_OF, REGISTERED_NAME, PERSONAL };
