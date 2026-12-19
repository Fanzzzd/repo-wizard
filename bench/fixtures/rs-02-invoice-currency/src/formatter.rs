use crate::{
    invoice::{total, InvoiceLine},
    money::Money,
    tax::TaxRule,
};

pub fn display(amount: &Money) -> String {
    format!("USD {}.{:02}", amount.cents / 100, amount.cents.abs() % 100)
}

pub fn receipt(lines: &[InvoiceLine], rule: TaxRule) -> String {
    display(&total(lines, rule))
}
