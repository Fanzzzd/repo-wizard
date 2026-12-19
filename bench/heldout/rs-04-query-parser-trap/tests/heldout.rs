use query_parser_trap::{
    ast::{EvalError, Expr, ParseError::*},
    evaluator::{matches, Row},
    parser::parse,
    search::filter,
};

#[test]
fn source_slices() {
    let source = String::from("  _x2 != 'a != b? '  ");
    let expr: Expr<'_> = parse(&source).unwrap();
    assert_eq!(expr, Expr::Ne("_x2", "a != b? "));
    if let Expr::Ne(key, value) = expr {
        assert_eq!(key.as_ptr(), source[2..].as_ptr());
        assert_eq!(value.as_ptr(), source[10..].as_ptr());
    }
    assert_eq!(parse("  status ? "), Ok(Expr::Exists("status")));
    assert_eq!(parse("name=''"), Ok(Expr::Eq("name", "")));
    assert_eq!(parse("code= 404"), Ok(Expr::Eq("code", "404")));
}

#[test]
fn errors() {
    for (s, e) in [
        ("9x?", InvalidField),
        ("bad-name=x", InvalidField),
        ("=v", InvalidField),
        ("flag", InvalidOperator),
        ("x > 3", InvalidOperator),
        ("x!= ", MissingValue),
        ("x='oops", Unterminated),
        ("x?foo", Trailing),
        ("x='a'b", Trailing),
        ("x=a b", Trailing),
    ] {
        assert_eq!(parse(s), Err(e), "{s}")
    }
}

#[test]
fn absent_is_not_unequal() {
    let rows = [
        Row::new(),
        Row::from([("x".into(), "".into())]),
        Row::from([("x".into(), "yes".into())]),
    ];
    for expr in [Expr::Eq("x", ""), Expr::Ne("x", "yes")] {
        assert_eq!(
            matches(&expr, &rows[0]),
            Err(EvalError::MissingField("x".into()))
        )
    }
    assert_eq!(matches(&Expr::Exists("x"), &rows[0]), Ok(false));
    assert_eq!(matches(&Expr::Exists("x"), &rows[1]), Ok(true));
    assert_eq!(filter("x?", &rows).unwrap(), vec![&rows[1], &rows[2]]);
    assert_eq!(filter("x != 'yes'", &rows).unwrap(), vec![&rows[1]]);
    assert_eq!(filter("x = ''", &rows).unwrap(), vec![&rows[1]]);
}

#[test]
fn borrowed_equality_and_empty_keys() {
    let text = String::from("user_id = active");
    let Expr::Eq(field, value) = parse(&text).unwrap() else {
        panic!("expected an equality expression");
    };
    assert_eq!(field.as_ptr(), text.as_ptr());
    assert_eq!(value.as_ptr(), text[10..].as_ptr());
    assert_eq!(parse("user_id == active"), Err(InvalidOperator));
    assert_eq!(parse(" ?"), Err(InvalidField));
    assert_eq!(parse("user_id != '  '"), Ok(Expr::Ne("user_id", "  ")));
}
