# Pricing Lookup UI Reference Review

**Date:** 2026-11-30. **Scope:** local super-admin fixture page at `/sfo/pricing-lookup`.

| Evidence | Transferable pattern | Control Hub choice and acceptance |
| --- | --- | --- |
| [Xero contact activity guidance](https://central.xero.com/0/article/Contacts-in-Xero?userregion=true) describes finding a contact, then viewing and filtering its transactions. The supplied SFO screenshots show staff opening a contact before an earlier invoice. | Keep the customer identity visible while narrowing to transactions. | Default to **By customer**: search a sample contact, select an item from their eligible invoices, then show historical unit amount and invoice-line history. The contact and item remain visible; a different customer never inherits the selected price. |
| [Salesforce list-view guidance](https://help.salesforce.com/s/articleView?id=000392853&language=en_US&type=1) describes searchable, filtered record lists. The sponsor described finding product code and price from a customer in Salesforce. | Let users narrow records without obscuring what collection is being searched. | Provide a secondary **By item** view with one latest eligible invoice per distinct customer. Label this as sample historical evidence, not a Salesforce or contractual price. |

The page uses existing Control Hub `PageTitle`, `Card`, `Input`, `Button`, `Badge`, `Tabs`, and `Table` components. Pricing evidence keeps invoice status, date, currency, discount, line amount, tax, and known credit effects separate. On narrow screens the history becomes stacked cards, preserving the same facts without horizontal page overflow. A missing sample or simulated failure must not imply that Xero has no earlier sale. Browser checks are recorded in the [task tracker](task-tracker.md).
