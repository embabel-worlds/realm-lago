; Pure functions over Lago's records, called in a Lisp code-mode script as built-ins are. Each takes
; anything with the fields it reads: a node of the type, or a query's row with those columns.
; A host whose code mode has no Lisp ignores this directory.

(defn unpaid?
  "A bill not yet paid: a finalized invoice whose payment is pending or failed"
  [i]
  (let [s (get-or (:paymentStatus i) "")]
    (and (= (get-or (:invoiceStatus i) "") "finalized") (or (= s "pending") (= s "failed")))))

(defn issued-between?
  "Issued by Lago on a day from `from` to `to`, both yyyy-MM-dd and inclusive"
  [i from to]
  (let [d (get-or (:issuedOn i) "")] (and (>= d from) (<= d to))))

(defn active-on?
  "A subscription billing on `day` (yyyy-MM-dd): active, started by the end of that day, and not terminated before it"
  [s day]
  (and (= (get-or (:status s) "") "active")
       (<= (get-or (:startedOn s) "9999") (str day "T23:59:59.999Z"))
       (> (get-or (:terminatedOn s) "9999") day)))
