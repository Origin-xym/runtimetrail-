//! `#[trace]` 属性宏：在函数开头插一个 guard，函数返回时上报退出事件。
//!
//! 符号格式 `src/main.rs#fn` / `src/main.rs.Type#method`，由运行时裁掉 `.rs`。

use proc_macro::TokenStream;
use quote::quote;
use syn::{parse_macro_input, FnArg, ItemFn};

#[proc_macro_attribute]
pub fn trace(_attr: TokenStream, item: TokenStream) -> TokenStream {
    let func = parse_macro_input!(item as ItemFn);
    let attrs = &func.attrs;
    let vis = &func.vis;
    let sig = &func.sig;
    let block = &func.block;
    let name = &sig.ident;

    let has_self = sig.inputs.iter().any(|arg| matches!(arg, FnArg::Receiver(_)));

    let guard = if has_self {
        quote! {
            let __xunji_ty = ::std::any::type_name::<Self>();
            let __xunji_short = __xunji_ty.rsplit("::").next().unwrap_or(__xunji_ty);
            let _xunji_guard =
                ::xunji_probe::enter_typed(file!(), stringify!(#name), Some(__xunji_short));
        }
    } else {
        quote! {
            let _xunji_guard = ::xunji_probe::enter(file!(), stringify!(#name));
        }
    };

    let expanded = quote! {
        #(#attrs)*
        #vis #sig {
            #guard
            #block
        }
    };
    expanded.into()
}
