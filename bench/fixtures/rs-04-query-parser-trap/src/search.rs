use crate::{
    ast::ParseError,
    evaluator::{matches, Row},
    parser::parse,
};

pub fn filter<'r>(
    text: &str,
    rows: &'r [Row],
) -> Result<Vec<&'r Row>, ParseError> {
    let condition = parse(text)?;
    Ok(rows.iter().filter(|row| matches(&condition, row)).collect())
}
