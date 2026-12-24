use crate::ast::Expr;
pub type Row = std::collections::BTreeMap<String, String>;

pub fn matches(expr: &Expr, row: &Row) -> bool {
    match expr {
        Expr::Eq(key, value) => row.get(key) == Some(value),
    }
}
