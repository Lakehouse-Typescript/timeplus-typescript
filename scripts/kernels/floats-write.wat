;; The upper half of the product of two numbers of 64 bits.
(func $high_product (param $a i64) (param $b i64) (result i64)
	(local $low_a i64) (local $low_b i64) (local $one i64) (local $two i64) (local $middle i64)
	(local.set $low_a (i64.and (local.get $a) (i64.const 0xffffffff)))
	(local.set $low_b (i64.and (local.get $b) (i64.const 0xffffffff)))
	(local.set $a (i64.shr_u (local.get $a) (i64.const 32)))
	(local.set $b (i64.shr_u (local.get $b) (i64.const 32)))
	(local.set $one (i64.mul (local.get $a) (local.get $low_b)))
	(local.set $two (i64.mul (local.get $low_a) (local.get $b)))
	(local.set $middle (i64.shr_u
		(i64.add
			(i64.add (i64.shr_u (i64.mul (local.get $low_a) (local.get $low_b)) (i64.const 32)) (i64.and (local.get $one) (i64.const 0xffffffff)))
			(i64.and (local.get $two) (i64.const 0xffffffff)))
		(i64.const 32)))
	(i64.add
		(i64.add (i64.mul (local.get $a) (local.get $b)) (local.get $middle))
		(i64.add (i64.shr_u (local.get $one) (i64.const 32)) (i64.shr_u (local.get $two) (i64.const 32)))))

;; The product of a number and the power of ten in the two halves at $power, without its lowest 128 bits. The last bit of the result is set
;; if any of these is.
(func $scaled (param $power i32) (param $n i64) (result i64)
	(local $carry i64) (local $low i64) (local $high i64)
	(local.set $carry (call $high_product (i64.load offset=8 (local.get $power)) (local.get $n)))
	(local.set $low (i64.add (i64.mul (i64.load (local.get $power)) (local.get $n)) (local.get $carry)))
	(local.set $high (i64.add
		(call $high_product (i64.load (local.get $power)) (local.get $n))
		(i64.extend_i32_u (i64.lt_u (local.get $low) (local.get $carry)))))
	(i64.or (local.get $high) (i64.extend_i32_u (i64.lt_u (i64.const 1) (local.get $low)))))

;; The shortest decimal number that is read as $n * 2^$exponent, and the nearest one among those: the algorithm Schubfach by Raffaello
;; Giulietti. $closer is 1 if the number below is only half as far away as the one above. The result is without its power of ten, whose
;; exponent goes to $note. $powers has the highest 128 bits of 10^-292 to 10^324, each rounded up, the upper half first.
(func $shortest (param $n i64) (param $exponent i32) (param $closer i32) (param $powers i32) (param $note i32) (result i64)
	(local $k i32) (local $shift i64) (local $odd i64) (local $value i64) (local $lower i64) (local $upper i64) (local $short i64)
	(local $below i32) (local $above i32)
	(local.set $k (i32.shr_s
		(i32.sub (i32.mul (local.get $exponent) (i32.const 1262611)) (i32.mul (local.get $closer) (i32.const 524031)))
		(i32.const 22)))
	(local.set $shift (i64.extend_i32_u (i32.add
		(i32.add (local.get $exponent) (i32.const 1))
		(i32.shr_s (i32.mul (i32.sub (i32.const 0) (local.get $k)) (i32.const 1741647)) (i32.const 19)))))
	(local.set $powers (i32.add (local.get $powers) (i32.shl (i32.sub (i32.const 292) (local.get $k)) (i32.const 4))))
	(local.set $odd (i64.and (local.get $n) (i64.const 1)))
	(local.set $n (i64.shl (local.get $n) (i64.const 2)))
	;; The ends of the interval count only for even numbers.
	(local.set $lower (i64.add (local.get $odd) (call $scaled (local.get $powers) (i64.shl
		(i64.add (i64.sub (local.get $n) (i64.const 2)) (i64.extend_i32_u (local.get $closer)))
		(local.get $shift)))))
	(local.set $upper (i64.sub
		(call $scaled (local.get $powers) (i64.shl (i64.add (local.get $n) (i64.const 2)) (local.get $shift)))
		(local.get $odd)))
	(local.set $value (call $scaled (local.get $powers) (i64.shl (local.get $n) (local.get $shift))))
	(local.set $n (i64.shr_u (local.get $value) (i64.const 2)))
	(if (i32.eqz (i64.lt_u (local.get $n) (i64.const 10))) (then
		(local.set $short (i64.div_u (local.get $n) (i64.const 10)))
		(local.set $below (i32.eqz (i64.lt_u (i64.mul (local.get $short) (i64.const 40)) (local.get $lower))))
		(local.set $above (i32.eqz (i64.lt_u
			(local.get $upper)
			(i64.add (i64.mul (local.get $short) (i64.const 40)) (i64.const 40)))))
		(if (i32.ne (local.get $below) (local.get $above)) (then
			(i32.store (local.get $note) (i32.add (local.get $k) (i32.const 1)))
			(return (i64.add (local.get $short) (i64.extend_i32_u (local.get $above))))))))
	(i32.store (local.get $note) (local.get $k))
	(local.set $short (i64.shl (local.get $n) (i64.const 2)))
	(local.set $below (i32.eqz (i64.lt_u (local.get $short) (local.get $lower))))
	(local.set $above (i32.eqz (i64.lt_u (local.get $upper) (i64.add (local.get $short) (i64.const 4)))))
	(if (i32.eq (local.get $below) (local.get $above)) (then
		;; Both or none of the two neighbours are good, so the nearer one it is, or the even one.
		(local.set $short (i64.add (local.get $short) (i64.const 2)))
		(local.set $above (i32.or
			(i64.lt_u (local.get $short) (local.get $value))
			(i32.and (i64.eq (local.get $short) (local.get $value)) (i32.wrap_i64 (i64.and (local.get $n) (i64.const 1))))))))
	(i64.add (local.get $n) (i64.extend_i32_u (local.get $above))))

;; Writes a number, given by its digits and the exponent of ten behind them, as JavaScript does: with an exponent below 10^-6 and from 10^21
;; on. There is no + in front of exponents. $digits has room for 64 bytes, the first 8 of which are zeros.
(func $scientific_text (param $value i64) (param $exponent i32) (param $digits i32) (param $o i32) (result i32)
	(local $size i32) (local $point i32) (local $end i32) (local $zeros i32) (local $tail i64)
	(local.set $digits (i32.add (local.get $digits) (i32.const 8)))
	(local.set $end (call $integer_text (local.get $value) (local.get $digits)))
	(local.set $point (i32.add (i32.sub (local.get $end) (local.get $digits)) (local.get $exponent)))
	(loop $strip
		(local.set $tail (i64.xor (i64.load (i32.sub (local.get $end) (i32.const 8))) (i64.const 0x3030303030303030)))
		(local.set $zeros (i32.shr_u (i32.wrap_i64 (i64.clz (local.get $tail))) (i32.const 3)))
		(local.set $end (i32.sub (local.get $end) (local.get $zeros)))
		(br_if $strip (i32.eq (local.get $zeros) (i32.const 8))))
	(local.set $size (i32.sub (local.get $end) (local.get $digits)))
	(if (i32.lt_u (i32.sub (local.get $point) (i32.const 1)) (i32.const 21)) (then
		(if (i32.ge_u (local.get $point) (local.get $size)) (then
			(v128.store (local.get $end) (i8x16.splat (i32.const 48)))
			(v128.store offset=16 (local.get $end) (i8x16.splat (i32.const 48)))
			(v128.store (local.get $o) (v128.load (local.get $digits)))
			(i64.store offset=16 (local.get $o) (i64.load offset=16 (local.get $digits)))
			(return (i32.add (local.get $o) (local.get $point)))))
		(v128.store (local.get $o) (v128.load (local.get $digits)))
		(local.set $digits (i32.add (local.get $digits) (local.get $point)))
		(local.set $end (i32.add (local.get $o) (local.get $point)))
		(i32.store8 (local.get $end) (i32.const 46))
		(v128.store offset=1 (local.get $end) (v128.load (local.get $digits)))
		(return (i32.add (i32.add (local.get $o) (local.get $size)) (i32.const 1)))))
	(if (i32.lt_u (i32.add (local.get $point) (i32.const 5)) (i32.const 6)) (then
		(i64.store (local.get $o) (i64.const 0x3030303030302e30))
		(local.set $o (i32.add (i32.add (local.get $o) (i32.const 2)) (i32.sub (i32.const 0) (local.get $point))))
		(v128.store (local.get $o) (v128.load (local.get $digits)))
		(i32.store8 offset=16 (local.get $o) (i32.load8_u offset=16 (local.get $digits)))
		(return (i32.add (local.get $o) (local.get $size)))))
	(i32.store8 (local.get $o) (i32.load8_u (local.get $digits)))
	(local.set $o (i32.add (local.get $o) (i32.const 1)))
	(if (i32.gt_u (local.get $size) (i32.const 1)) (then
		(i32.store8 (local.get $o) (i32.const 46))
		(v128.store offset=1 (local.get $o) (v128.load offset=1 (local.get $digits)))
		(local.set $o (i32.add (local.get $o) (local.get $size)))))
	(i32.store8 (local.get $o) (i32.const 101))
	(local.set $o (i32.add (local.get $o) (i32.const 1)))
	(local.set $point (i32.sub (local.get $point) (i32.const 1)))
	(if (i32.lt_s (local.get $point) (i32.const 0)) (then
		(i32.store8 (local.get $o) (i32.const 45))
		(local.set $o (i32.add (local.get $o) (i32.const 1)))
		(local.set $point (i32.sub (i32.const 0) (local.get $point)))))
	(call $integer_text (i64.extend_i32_u (local.get $point)) (local.get $o)))

;; Writes $count floats one behind the other to $o, each with the fewest digits that give the same number when they are read. They have 64
;; bits, or 32 if $single is 1. $powers is a table as in $shortest, and behind it, at $note, is room for 72 bytes. The end of each text goes
;; to $ends, counted from the first $o, and the last one is the result. Up to 24 bytes behind the output may be written to.
(func $floats_write (export "floats_write") (param $from i32) (param $count i32) (param $single i32) (param $powers i32) (param $note i32) (param $ends i32) (param $o i32) (result i32)
	(local $first i32) (local $last i32) (local $exponent i32) (local $most i32) (local $bias i32) (local $step i32) (local $value i64)
	(local $width i64) (local $hidden i64) (local $sign i64)
	(local.set $first (local.get $o))
	(local.set $step (i32.shr_u (i32.const 8) (local.get $single)))
	(local.set $last (i32.add (local.get $from) (i32.mul (local.get $count) (local.get $step))))
	(local.set $width (i64.const 52))
	(local.set $most (i32.const 2047))
	(local.set $bias (i32.const 1075))
	(if (local.get $single) (then
		(local.set $width (i64.const 23))
		(local.set $most (i32.const 255))
		(local.set $bias (i32.const 150))))
	(local.set $hidden (i64.shl (i64.const 1) (local.get $width)))
	(i64.store offset=8 (local.get $note) (i64.const 0))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(block $written
				(if (local.get $single)
					(then
						(local.set $value (i64.extend_i32_u (i32.load (local.get $from))))
						(local.set $sign (i64.shr_u (local.get $value) (i64.const 31))))
					(else
						(local.set $value (i64.load (local.get $from)))
						(local.set $sign (i64.shr_u (local.get $value) (i64.const 63)))))
				(local.set $exponent (i32.and (i32.wrap_i64 (i64.shr_u (local.get $value) (local.get $width))) (local.get $most)))
				(local.set $value (i64.and (local.get $value) (i64.sub (local.get $hidden) (i64.const 1))))
				(if (i32.and (i32.eq (local.get $exponent) (local.get $most)) (i32.eqz (i64.eqz (local.get $value)))) (then
					(i32.store (local.get $o) (i32.const 0x006e616e))
					(local.set $o (i32.add (local.get $o) (i32.const 3)))
					(br $written)))
				(if (i32.wrap_i64 (local.get $sign)) (then
					(i32.store8 (local.get $o) (i32.const 45))
					(local.set $o (i32.add (local.get $o) (i32.const 1)))))
				(if (i32.eq (local.get $exponent) (local.get $most)) (then
					(i32.store (local.get $o) (i32.const 0x00666e69))
					(local.set $o (i32.add (local.get $o) (i32.const 3)))
					(br $written)))
				(if (i32.eqz (local.get $exponent))
					(then
						(if (i64.eqz (local.get $value)) (then
							(i32.store8 (local.get $o) (i32.const 48))
							(local.set $o (i32.add (local.get $o) (i32.const 1)))
							(br $written)))
						(local.set $value (call $shortest
							(local.get $value)
							(i32.sub (i32.const 1) (local.get $bias))
							(i32.const 0)
							(local.get $powers)
							(local.get $note))))
					(else
						(local.set $sign (local.get $value))
						(local.set $value (i64.or (local.get $value) (local.get $hidden)))
						;; Whole numbers have all of their digits.
						(local.set $exponent (i32.sub (local.get $bias) (local.get $exponent)))
						(if (i32.and
								(i32.le_u (local.get $exponent) (i32.wrap_i64 (local.get $width)))
								(i32.le_u (local.get $exponent) (i32.wrap_i64 (i64.ctz (local.get $value))))) (then
							(local.set $o (call $integer_text
								(i64.shr_u (local.get $value) (i64.extend_i32_u (local.get $exponent)))
								(local.get $o)))
							(br $written)))
						(local.set $value (call $shortest
							(local.get $value)
							(i32.sub (i32.const 0) (local.get $exponent))
							(i32.and
								(i64.eqz (local.get $sign))
								(i32.ne (local.get $exponent) (i32.sub (local.get $bias) (i32.const 1))))
							(local.get $powers)
							(local.get $note)))))
				(local.set $o (call $scientific_text
					(local.get $value)
					(i32.load (local.get $note))
					(i32.add (local.get $note) (i32.const 8))
					(local.get $o))))
			(i32.store (local.get $ends) (i32.sub (local.get $o) (local.get $first)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(local.set $from (i32.add (local.get $from) (local.get $step)))
			(br $next)))
	(i32.sub (local.get $o) (local.get $first)))
